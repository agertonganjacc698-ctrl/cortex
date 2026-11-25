// A named Profile has one engine writer. Default workbench chats keep their
// existing parallelism, with a direct Bot turn taking its own exclusive slot.
export function createLiveTurnQueue() {
  const profiles = new Map();
  return function enqueue(profile, exclusive) {
    let lane = profiles.get(profile);
    if (!lane) {
      lane = { active: new Set(), pending: [] };
      profiles.set(profile, lane);
    }
    const drain = () => {
      for (const next of lane.pending) {
        if ([...lane.active].some((turn) => turn.exclusive) ||
            (next.exclusive && lane.active.size > 0)) break;
        lane.active.add(next);
        next.resolve(true);
      }
      lane.pending = lane.pending.filter((turn) => !lane.active.has(turn));
      if (!lane.active.size && !lane.pending.length && profiles.get(profile) === lane) {
        profiles.delete(profile);
      }
    };
    let resolve;
    const ready = new Promise((done) => { resolve = done; });
    const turn = { exclusive, resolve };
    lane.pending.push(turn);
    drain();
    return {
      ready,
      queued: !lane.active.has(turn),
      cancel() {
        const position = lane.pending.indexOf(turn);
        if (position < 0) return false;
        lane.pending.splice(position, 1);
        resolve(false);
        drain();
        return true;
      },
      release() {
        if (lane.active.delete(turn)) drain();
      },
    };
  };
}
