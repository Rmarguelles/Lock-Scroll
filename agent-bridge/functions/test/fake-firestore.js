// The slice of the Admin SDK's Firestore the bridge uses, in memory.
export function fakeFirestore(initial = {}) {
  const docs = new Map(Object.entries(initial));   // 'a/b/c/d' -> data
  const reads = [];                                // collection reads, for tests
  const clone = d => JSON.parse(JSON.stringify(d));
  const docRef = path => ({
    id: path.split('/').pop(),
    path,
    collection: name => colRef(path + '/' + name),
    get: async () => ({ id: path.split('/').pop(), exists: docs.has(path), data: () => (docs.has(path) ? clone(docs.get(path)) : undefined) }),
    set: async data => { docs.set(path, clone(data)); },
    create: async data => {
      if (docs.has(path)) { const e = new Error('6 ALREADY_EXISTS: ' + path); e.code = 6; throw e; }
      docs.set(path, clone(data));
    },
    update: async patch => {
      if (!docs.has(path)) throw new Error('NOT_FOUND: ' + path);
      docs.set(path, Object.assign(clone(docs.get(path)), clone(patch)));
    },
    delete: async () => { docs.delete(path); }
  });
  const OPS = {
    '==': (a, b) => a === b, '>=': (a, b) => a !== undefined && a >= b, '>': (a, b) => a !== undefined && a > b,
    '<': (a, b) => a !== undefined && a < b, in: (a, b) => b.includes(a)
  };
  // Like Firestore, a filter leaves out documents without the field
  const colRef = (path, filters = []) => ({
    path,
    doc: id => docRef(path + '/' + id),
    where: (field, op, value) => colRef(path, filters.concat([[field, op, value]])),
    get: async () => {
      reads.push(path + (filters.length ? ' where ' + filters.map(f => f.join(' ')).join(', ') : ''));
      const hits = [...docs.keys()].filter(p => p.startsWith(path + '/') && !p.slice(path.length + 1).includes('/'))
        .filter(p => filters.every(([f, op, v]) => OPS[op](docs.get(p)[f], v)));
      const list = hits.map(p => ({ id: p.split('/').pop(), data: () => clone(docs.get(p)) }));
      return { docs: list, size: list.length, empty: !list.length, forEach: f => list.forEach(f) };
    }
  });
  return { docs, reads, collection: name => colRef(name) };
}
