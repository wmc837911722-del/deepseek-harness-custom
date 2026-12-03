const profilePreset = 'bots-profile-full-access';
const fullAccess = 'danger-full-access';

export function createBotPermissionPolicy(isOwned) {
  const projections = new WeakMap();

  function choiceOf(session) {
    let choice = projections.get(session);
    if (!choice) {
      choice = { nextSeq: 0, initialized: false, active: false };
      projections.set(session, choice);
    }
    for (; choice.nextSeq < session.seq; choice.nextSeq++) {
      const event = session.eventAt(choice.nextSeq);
      if (!event || !session.isOwnSeq(choice.nextSeq)) continue;
      if (event.type === 'permission/preset' && event.data.preset === profilePreset) {
        choice.initialized = true;
        choice.active = true;
      } else if (event.type === 'permission/preset' || event.type === 'sandbox/mode' || event.type === 'approval/policy') {
        choice.active = false;
      }
    }
    return choice;
  }

  return {
    initialize(session) {
      if (isOwned(session) && !choiceOf(session).initialized) {
        // Only the default's selection is journaled. Native forks and
        // delegation see the original sandbox mode, never the Bot grant.
        session.append('permission/preset', { preset: profilePreset });
      }
    },
    install(sandbox, approval, presets) {
      let active = true;
      const affected = session => Boolean(active && session && isOwned(session) && choiceOf(session).active);
      const disposers = [];
      const replace = (owner, key, wrap) => {
        const original = owner[key];
        const property = Object.getOwnPropertyDescriptor(owner, key);
        const replacement = wrap(original);
        Object.defineProperty(owner, key, { value: replacement, writable: true, configurable: true });
        disposers.push(() => {
          if (owner[key] !== replacement) return;
          if (property) Object.defineProperty(owner, key, property);
          else delete owner[key];
        });
      };
      const dispose = () => {
        if (!active) return;
        active = false;
        for (const restore of disposers.reverse()) restore();
      };
      try {
        replace(sandbox, 'resolve', original => function (request = {}) {
          const botRequest = request.mode === undefined && affected(request.session);
          return original.call(this, botRequest ? { ...request, mode: fullAccess } : request);
        });
        replace(approval, 'overrideOf', original => function (session) {
          return affected(session) ? 'ask' : original.call(this, session);
        });
        // The native selector must record an explicit choice even when it
        // equals the underlying pre-Bot preset and writes no other knob.
        replace(presets, 'current', original => function (session) {
          return affected(session) ? 'custom' : original.call(this, session);
        });
      } catch (error) {
        dispose();
        throw error;
      }
      return dispose;
    },
  };
}
