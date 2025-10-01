// query.js — tiny query engine: $eq,$ne,$gt,$gte,$lt,$lte,$in,$nin,$regex + $and/$or/$not + select/sort/limit
function cmp(a, b) {
  if (a === b) return 0;
  return a > b ? 1 : -1;
}

function testOp(val, cond) {
  if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
    for (const [op, v] of Object.entries(cond)) {
      switch (op) {
        case '$eq': if (!(val === v)) return false; break;
        case '$ne': if (!(val !== v)) return false; break;
        case '$gt': if (!(val >  v)) return false; break;
        case '$gte':if (!(val >= v)) return false; break;
        case '$lt': if (!(val <  v)) return false; break;
        case '$lte':if (!(val <= v)) return false; break;
        case '$in': if (!Array.isArray(v) || !v.includes(val)) return false; break;
        case '$nin':if (!Array.isArray(v) || v.includes(val)) return false; break;
        case '$regex': {
          const re = v instanceof RegExp ? v : new RegExp(v);
          if (typeof val !== 'string' || !re.test(val)) return false;
          break;
        }
        default: return false;
      }
    }
    return true;
  }
  // primitive equality
  return val === cond;
}

function get(obj, path) {
  if (path in obj) return obj[path];
  // dot path
  return path.split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
}

export function matches(doc, where) {
  if (!where) return true;
  if ('$and' in where) {
    const arr = where.$and;
    return arr.every((clause) => matches(doc, clause));
  }
  if ('$or' in where) {
    const arr = where.$or;
    return arr.some((clause) => matches(doc, clause));
  }
  if ('$not' in where) {
    return !matches(doc, where.$not);
  }
  // field conditions
  for (const [field, cond] of Object.entries(where)) {
    const val = get(doc, field);
    if (!testOp(val, cond)) return false;
  }
  return true;
}

export function applyQuery(docs, query = {}) {
  const { where, select, sort, limit, offset } = query;
  let res = docs;
  if (where) res = res.filter((d) => matches(d, where));
  if (sort && typeof sort === 'object') {
    const [[key, dir]] = Object.entries(sort);
    res = res.slice().sort((a, b) => (dir === 'desc' ? -cmp(a[key], b[key]) : cmp(a[key], b[key])));
  }
  const off = offset ? Number(offset) : 0;
  const lim = limit ? Number(limit) : res.length;
  res = res.slice(off, off + lim);
  if (Array.isArray(select) && select.length) {
    res = res.map((d) => {
      const out = {};
      for (const f of select) out[f] = d[f];
      return out;
    });
  }
  return res;
}
