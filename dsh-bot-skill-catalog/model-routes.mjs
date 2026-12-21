import { rustCall } from './rust-core.mjs';

// The browser uses the very same immutable decision table, embedded by
// build.py. It never needs access to Node's filesystem or the user's models.
const pickerPolicy = rustCall('bots.model.picker');
export const modelRoutes = Object.freeze(pickerPolicy.routes);

export function routeForPicker(provider, model, previous, fastModels) {
  const available = fastModels.has(model);
  const rule = pickerPolicy.transitions.find(row =>
    row.previous === previous && row.selected === provider && row.available === available);
  return { provider, model, ...rule?.result };
}

export function speedOf(provider) {
  return rustCall('bots.model.speed', { provider }) ?? undefined;
}

export function targetRoute(provider, speed) {
  if (speed === undefined) return provider;
  return rustCall('bots.model.route', { provider, speed });
}

export function browserRoutes() {
  return `const pickerPolicy = ${JSON.stringify(pickerPolicy)};
    const modelRoutes = Object.freeze(pickerPolicy.routes);
    ${routeForPicker.toString()}`;
}
