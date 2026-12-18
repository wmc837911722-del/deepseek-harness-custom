"""Adapt only the published Codingns4DSH client presentation. No install scripts."""
import base64
import hashlib
import io
import json
from pathlib import Path
import sys
import tarfile

INTEGRITY = 'Xjd93m01LoN0umDgjt4NLsDHnrTyznNkP7nOE2isbp4gtLUbJg0ofLB0C3rfVw2SRjUd6yiHy2VvCQh3HELF3Q=='
VERSION = '0.3.0-rc.3+local.harness.3'


def adapt(source):
    def replace(old, new):
        nonlocal source
        if source.count(old) != 1:
            raise ValueError('unexpected upstream slot: ' + old[:60])
        source = source.replace(old, new)

    # The public slots carry per-session props. Look up the local workbench
    # presentation at render time so either plugin can mount/unmount first.
    anchor = 'function registerCliConversationSlots(slots, rpc, locale, readNativeTranslationEnabled, settings) {'
    replace(anchor, anchor + '''
            const heroSlot = "conversation.hero.options";
            const subscribe = (fn) => slots.subscribe(heroSlot, fn);
            const view = () => slots.entriesOfSlot(heroSlot).find(e => e.options.id === "agent-workbench")?.component?.codingns;
            function withPresentation(Component) {
                function Bound(props) {
                    const workbench = react.useSyncExternalStore(subscribe, view);
                    return react.createElement(Component, { ...props, workbench });
                }
                if (Component === AgentSlot) {
                    // Reuse the local settings catalog before the session picker
                    // filters out unavailable adapters. Never return raw RPC.
                    const api = require_agent_host_catalog;
                    const local = api.createCliSettingsRpc(rpc, null, locale);
                    Bound.codingnsCatalog = {
                        watch(value, failure) {
                            return api.watchAdapterCatalog(local, undefined, value, failure);
                        },
                        async refresh() {
                            await api.callCliRpc(local, "catalog/refresh", {}, AbortSignal.timeout(30000));
                            api.notifyAdapterCatalogChanged(local);
                            if (rpc !== local) api.notifyAdapterCatalogChanged(rpc);
                        },
                        async auth(adapterId) {
                            const result = await api.callCliRpc(local, "subscription",
                                { adapterId, refresh: true }, AbortSignal.timeout(15000));
                            return result?.providerUsage?.authenticated ?? null;
                        },
                        Icon({id, name, size}) {
                            const src = api.providerIconUrl(id);
                            if (!src) return react.createElement(ProviderIconFallback, {name, size});
                            return react.createElement("img", {src, alt: "", draggable: false,
                                style: applyProviderIconShape(id, {width: size, height: size, objectFit: "contain"})});
                        }
                    };
                }
                return Bound;
            }''')
    # Leave the entire upstream model slot intact, including its speed menu.
    replace('}, AgentSlot));', '}, withPresentation(AgentSlot)));')

    # Report a failed first read to the same control. Retrying subscribes
    # again through the existing per-session cache and its stale-read guards.
    replace('function useSelection(sessionId, rpc) {',
            'function useSelection(sessionId, rpc, attempt = 0, failed) {')
    replace('}).catch(() => void 0);\n\t\t\t\tconst listeners = selectionListeners.get(sessionId)',
            '}).catch(() => { if (active) failed?.(sessionId); });\n\t\t\t\tconst listeners = selectionListeners.get(sessionId)')
    replace('}, [rpc, sessionId]);\n\t\t\tconst update = (next) => {',
            '}, [rpc, sessionId, attempt, failed]);\n\t\t\tconst update = (next) => {')
    replace('const [selection, update] = useSelection(sessionId, props.rpc);\n\t\t\tconst rolesState =',
            '''const [readAttempt, setReadAttempt] = react.useState(0);
            const [failedSession, setFailedSession] = react.useState();
            const [selection, update] = useSelection(sessionId, props.rpc, readAttempt, setFailedSession);
            const rolesState =''')

    # Keep the original trigger for history, remote sessions and installations
    # without a matching hero. The plugin still owns selection, cache and RPC.
    anchor = 'return (0, react.createElement)("div", {\n\t\t\t\tref: rootRef,\n\t\t\t\tstyle: agentRootStyle,'
    replace(anchor, anchor.replace('return ', 'const original = '))
    end = '\n\t\t}\n\t\t/** 最近一次算好的 Agent 下拉位置'
    replace(end, '''
            if (!props.workbench || hasCrossHost || activeRoleSnapshot || !sessionId) return original;
            return react.createElement(props.workbench.Agent, {
                sessionId, adapterId: selection.adapterId, agents, locked, update,
                catalogReady: agentsFor === sessionId && !catalogFailed,
                configured: selections.has(sessionId),
                readFailed: failedSession === sessionId, catalogFailed,
                retry: () => {
                    if (!selections.has(sessionId)) {
                        setFailedSession(undefined);
                        setReadAttempt(n => n + 1);
                    }
                    if (catalogFailed) {
                        setCatalogFailed(false);
                        setAgentsFor(undefined);
                        setCatalogRetry(n => n + 1);
                    }
                },
                pending: () => selectionUpdates.has(sessionId)
            }, original);''' + end)

    return '// Local Harness presentation integration; see scripts/codingns-package.py.\n' + source


def build(src, dest):
    payload = Path(src).read_bytes()
    if base64.b64encode(hashlib.sha512(payload).digest()).decode() != INTEGRITY:
        raise ValueError('Expected the published @jingyi0605/codingns4dsh@0.3.0-rc.3 archive')
    changed = set()
    with tarfile.open(fileobj=io.BytesIO(payload), mode='r:gz') as package, tarfile.open(dest, 'w:gz') as out:
        for entry in package:
            if not entry.isfile():
                raise ValueError(entry.name)
            data = package.extractfile(entry).read()
            if entry.name == 'package/data/build/dist/client/bundle.js':
                data = adapt(data.decode()).encode()
                changed.add(entry.name)
            elif entry.name in ('package/package.json', 'package/version.json'):
                key = 'version' if entry.name == 'package/package.json' else 'pluginVersion'
                item = json.loads(data)
                if item[key] != '0.3.0-rc.3':
                    raise ValueError(entry.name)
                item[key] = VERSION
                data = (json.dumps(item, ensure_ascii=False, indent=2) + '\n').encode()
                changed.add(entry.name)
            entry.size = len(data)
            out.addfile(entry, io.BytesIO(data))
    if len(changed) != 3:
        raise ValueError(changed)
    print('local presentation files', sorted(changed))


if __name__ == '__main__':
    build(*sys.argv[1:])
