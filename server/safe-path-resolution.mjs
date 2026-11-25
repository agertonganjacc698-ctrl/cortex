import fs from 'node:fs';
import path from 'node:path';

/**
 * Resolve an absolute path, including nonexistent leaf components, through its
 * nearest existing ancestor. A dangling symlink, inaccessible ancestor, or
 * non-directory parent is an error; callers must reject rather than assume a
 * lexical path is safe. This is a classification helper, not an atomic open.
 */
export function resolvePathWithMissingLeaf(input) {
  if (typeof input !== 'string' || !path.isAbsolute(input)) {
    throw new TypeError('path must be absolute');
  }
  let current = path.normalize(input);
  const suffix = [];
  for (;;) {
    try {
      const resolved = fs.realpathSync.native(current);
      if (suffix.length && !fs.statSync(resolved).isDirectory()) {
        const error = new Error('existing ancestor is not a directory');
        error.code = 'ENOTDIR';
        throw error;
      }
      return path.join(resolved, ...suffix);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      // lstat sees a symlink even when its destination is missing. Treat it as
      // invalid rather than climbing past the link and trusting lexical scope.
      try {
        fs.lstatSync(current);
        throw Object.assign(new Error('dangling or inaccessible path'), { code: 'EUNSAFE_PATH' });
      } catch (statError) {
        if (statError?.code !== 'ENOENT') throw statError;
      }
      const parent = path.dirname(current);
      if (parent === current) throw error;
      suffix.unshift(path.basename(current));
      current = parent;
    }
  }
}

export function isPathWithin(root, candidate) {
  if (!path.isAbsolute(root) || !path.isAbsolute(candidate)) return false;
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}
