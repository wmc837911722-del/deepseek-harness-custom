// Both Windows adapters read package.json locally. Send only the candidate
// entry and name to Rust, which still checks the package and exact target.
export function npmCandidate(data, id) {
  if (typeof data?.name !== 'string') return
  const bin = data.bin
  if (typeof bin === 'string') return { name: data.name, bin }
  if (bin && Object.hasOwn(bin, id) && typeof bin[id] === 'string') {
    return { name: data.name, bin: { [id]: bin[id] } }
  }
}
