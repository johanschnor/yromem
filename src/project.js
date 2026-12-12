// Projekthukommelse: hvilket projekt (kodemappe) arbejder AI'en i?
//
// Et projekt identificeres af git-remoten (fx "git:github.com/anna/shop"), så samme repo får samme id på alle
// computere og hos alle i teamet, uanset hvor mappen ligger. Uden remote bruges mappenavnet ("dir:shop").
// Id'et gemmes kun krypteret i hukommelsen og som blind indeks-token, aldrig i klartekst.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Nærmeste mappe opad med .git (mappe eller fil, som i worktrees og submoduler). */
export function gitRoot(dir) {
  let d = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(d, '.git'))) return d;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
}

function gitConfigFile(root) {
  const dotgit = path.join(root, '.git');
  let gitDir = dotgit;
  try {
    if (fs.statSync(dotgit).isFile()) {
      const m = fs.readFileSync(dotgit, 'utf8').match(/^gitdir:\s*(.+)$/m);
      if (!m) return null;
      gitDir = path.resolve(root, m[1].trim());
    }
    const common = path.join(gitDir, 'commondir');
    if (fs.existsSync(common)) gitDir = path.resolve(gitDir, fs.readFileSync(common, 'utf8').trim());
  } catch { return null; }
  const f = path.join(gitDir, 'config');
  return fs.existsSync(f) ? f : null;
}

/** "git@github.com:Anna/Shop.git", "https://u@github.com/anna/shop" … → "github.com/anna/shop". Lokale stier → null. */
export function normalizeRemote(url) {
  let u = String(url ?? '').trim();
  if (!u) return null;
  const scp = u.match(/^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/); // git@host:owner/repo
  if (scp && !/^[a-z]+:\/\//i.test(u)) u = `${scp[1]}/${scp[2]}`;
  else {
    const m = u.match(/^[a-z+]+:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i);
    if (!m || /^file$/i.test(u.split(':')[0])) return null;
    u = `${m[1]}/${m[2]}`;
  }
  u = u.replace(/\.git\/?$/i, '').replace(/\/+$/, '').toLowerCase();
  return u.includes('/') ? u : null;
}

export function remoteOf(root) {
  const f = gitConfigFile(root);
  if (!f) return null;
  const text = fs.readFileSync(f, 'utf8');
  const sections = [...text.matchAll(/^\s*\[remote\s+"([^"]+)"\]([\s\S]*?)(?=^\s*\[|(?![\s\S]))/gm)];
  const pick = sections.find((s) => s[1] === 'origin') ?? sections[0];
  const url = pick?.[2].match(/^\s*url\s*=\s*(.+)$/m)?.[1];
  return url ? normalizeRemote(url) : null;
}

/**
 * Projektet for en mappe. requireGit: kun hvis mappen ligger i et git-repo (bruges ved automatisk genkendelse,
 * så fx hjemmemappen eller et programs egen mappe aldrig bliver et "projekt").
 */
export function projectFromPath(p, { requireGit = false, home = os.homedir() } = {}) {
  if (!p) return null;
  let dir = String(p).trim();
  if (dir.startsWith('file://')) dir = fileURLToPath(dir);
  dir = path.resolve(dir.replace(/^~(?=$|\/|\\)/, home));
  if (!fs.existsSync(dir)) return null;
  if (!fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
  const root = gitRoot(dir);
  if (!root && requireGit) return null;
  const top = root ?? dir;
  if (top === path.resolve(home) || top === path.parse(top).root) return null;
  const remote = root ? remoteOf(root) : null;
  const name = path.basename(top);
  return { key: remote ? `git:${remote}` : `dir:${name.toLowerCase()}`, name, root: top };
}
