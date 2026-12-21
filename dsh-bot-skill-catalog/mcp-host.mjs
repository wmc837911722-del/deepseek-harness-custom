// The 0.3 MCP host publishes its connection status on mount.ready. Reuse one
// isolated host per Agent and wait for a prior instance of the same server
// to finish releasing its name before starting the replacement.
const sessions = new WeakMap();

export function mountMcp(agent, api, config) {
  const ctx = agent.ctx;
  if (api.connectionStatusOf || !api.McpClientHost) return ctx.plugin(api, config);
  let session = sessions.get(agent);
  if (!session) {
    session = { host: new api.McpClientHost(ctx.isolate('mcpClientHost')), closing: new Map() };
    sessions.set(agent, session);
  }
  const { host, closing } = session;
  const name = config.serverName;
  const input = host.validate(config, ['bots', name]);
  const prior = closing.get(name);
  let current, disposed = false, stopping;
  const ready = (async () => {
    if (prior) await prior;
    if (disposed) return;
    current = host.mount(input);
    return current.ready;
  })();
  return {
    ready,
    dispose() {
      if (disposed) return stopping;
      disposed = true;
      stopping = (async () => {
        if (prior) await prior;
        const result = await current?.dispose();
        if (result?.cleanupError || result?.closeConfirmed === false) {
          throw new Error('MCP connection cleanup is incomplete');
        }
      })();
      closing.set(name, stopping);
      stopping.then(() => {
        if (closing.get(name) === stopping) closing.delete(name);
      }, () => {}); // Keep a failed cleanup in the map. A replacement must not overlap it.
      return stopping;
    },
  };
}
