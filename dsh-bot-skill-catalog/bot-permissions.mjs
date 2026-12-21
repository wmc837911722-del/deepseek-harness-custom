import { rustCall } from './rust-core.mjs';
const profilePreset = rustCall('bots.events.preset');

export function createBotPermissionPolicy(isOwned) {
  const projections = new WeakMap();

  function choiceOf(session) {
    let choice = projections.get(session);
    if (!choice || choice.nextSeq > session.seq) {
      choice = { nextSeq: 0, initialized: false, active: false };
      projections.set(session, choice);
    }
    const events = [];
    const nextSeq = session.seq;
    for (let i = choice.nextSeq; i < nextSeq; i++) {
      const event = session.eventAt(i);
      if (!event || !session.isOwnSeq(i)) continue;
      if (['permission/preset', 'sandbox/mode', 'approval/policy'].includes(event.type)) {
        events.push({ type: event.type, preset: event.data?.preset });
      }
    }
    if (events.length) Object.assign(choice, rustCall('bots.events.permission', { initialized: choice.initialized, active: choice.active, events }));
    choice.nextSeq = nextSeq;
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
      const grant = session => active && session && isOwned(session) ? choiceOf(session).grant : null;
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
          const mode = request.mode === undefined && grant(request.session)?.mode;
          return original.call(this, mode ? { ...request, mode } : request);
        });
        replace(approval, 'overrideOf', original => function (session) {
          return grant(session)?.approval ?? original.call(this, session);
        });
        // The native selector must record an explicit choice even when it
        // equals the underlying pre-Bot preset and writes no other knob.
        replace(presets, 'current', original => function (session) {
          return grant(session)?.preset ?? original.call(this, session);
        });
      } catch (error) {
        dispose();
        throw error;
      }
      return dispose;
    },
  };
}

// Slice to the host UTF-16 budget without passing an unpaired surrogate to Wasm.
export function checkAnswers(questions, answers) {
  return rustCall('bots.governance.answers', {
    questions: questions.map(q => ({ id: q.id, multiSelect: !!q.multiSelect, options: (q.options ?? []).map(o => o.label) })),
    answers: Array.isArray(answers) ? answers.map(a => a && typeof a === 'object' ? {
      id: a.id, selected: Array.isArray(a.selected) ? a.selected.map(s => typeof s === 'string' ? s : null) : null,
      custom: typeof a.custom === 'string' ? a.custom.trim().slice(0, 4000).replace(/[\ud800-\udbff]$/, '').toWellFormed() : '',
    } : null) : null,
  });
}
