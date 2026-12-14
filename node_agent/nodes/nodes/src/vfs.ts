// The nodes node keeps its project files in history, one unit per file. There is no host directory
// behind these abilities: `read` / `write` / `edit` / `list` / `glob` / `grep` and the page's
// `files-*` all go through this module, and every file is a `history` unit named `files/<path>`.
//
// A path has one of two shapes, so a project cannot grow an arbitrary tree:
//
//     <node>/<file>
//     <node>/src/<file>
//
// The node name is the project; `src` is the only subdirectory. Directories are derived from the
// file paths, because history holds units, not folders. Build output belongs in a temporary copy,
// never in history.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import type { ToolArgs } from '@node-agent/sdk';

/** One history capability, as `ctx.call('history', cap, args)` answers it: the value itself, and an
 *  error thrown. The name is the history cap only (`load` / `save` / `list` / `delete`). */
export type HistoryCall = (cap: string, args: ToolArgs) => Promise<unknown>;

type HistoryUnit = {
  revision: number;
  meta: unknown;
  createdAt: string;
  updatedAt: string;
};

type StoredFile = {
  path: string;
  content: string;
  revision: number;
  updatedAt: string;
};

const UNIT_PREFIX = 'files/';
const MAX_PATH = 255 - UNIT_PREFIX.length;
const MAX_READ = 256 * 1024;
const MAX_PREVIEW = 512 * 1024;
const MAX_WRITE = 1024 * 1024;
const MAX_LIST = 500;
const MAX_MATCHES = 200;
const MAX_FILES = 2000;
const MAX_GREP_BYTES = 1024 * 1024;
const NODE_NAME = /^[a-z][a-z0-9-]{0,63}$/;

const MIME: Record<string, string> = {
  '.css': 'text/css',
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.jsx': 'text/javascript',
  '.md': 'text/markdown',
  '.mjs': 'text/javascript',
  '.py': 'text/x-python',
  '.svg': 'image/svg+xml',
  '.toml': 'text/toml',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.txt': 'text/plain',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
};

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A virtual path as segments. Absolute paths, dot segments and backslashes are refused; a path is
 *  at most `<node>/<file>` or `<node>/src/<file>`. */
export function pathParts(input: string, allowRoot = false): string[] {
  const raw = input.trim();
  if (raw === '' || raw === '.') {
    if (allowRoot) return [];
    throw new Error('path wants a file or directory');
  }
  if (raw.startsWith('/') || raw.startsWith('\\') || raw.includes('\\'))
    throw new Error(`path must be a relative history path, not ${JSON.stringify(input)}`);

  const parts = raw.split('/');
  for (const part of parts) {
    if (part === '' || part === '.' || part === '..')
      throw new Error(`path must not contain empty, . or .. segments: ${JSON.stringify(input)}`);
    if (part.includes('\0')) throw new Error('path must not contain NUL');
  }
  if (parts.length > 3)
    throw new Error(
      `path may have at most two directory levels (<node>/<file> or <node>/src/<file>): ${input}`,
    );
  if (!NODE_NAME.test(parts[0] ?? ''))
    throw new Error(`path must start with a node name like "hello": ${input}`);
  if (parts.length === 3 && parts[1] !== 'src')
    throw new Error(`the only subdirectory is src, not ${JSON.stringify(parts[1])}: ${input}`);
  const joined = parts.join('/');
  if (joined.length > MAX_PATH) throw new Error(`path is longer than ${MAX_PATH} characters`);
  return parts;
}

function fileParts(input: string): string[] {
  const parts = pathParts(input);
  if (parts.length < 2) throw new Error(`path wants a file, not the project directory: ${input}`);
  return parts;
}

function unitId(parts: string[]): string {
  return `${UNIT_PREFIX}${parts.join('/')}`;
}

function pathOfUnit(id: string): string | null {
  if (!id.startsWith(UNIT_PREFIX)) return null;
  const path = id.slice(UNIT_PREFIX.length);
  try {
    pathParts(path);
    return path;
  } catch {
    return null;
  }
}

function mimeOf(path: string): string {
  return MIME[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

function bytes(value: string): number {
  return Buffer.byteLength(value);
}

/** A small glob matcher for paths: `*`, `?` and `**`, with slash as the separator. */
function globRegExp(pattern: string): RegExp {
  let out = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i] ?? '';
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        i += 1;
        if (pattern[i + 1] === '/') i += 1;
        out += '.*';
      } else out += '[^/]*';
    } else if (char === '?') out += '[^/]';
    else out += char.replace(/[\\^$+?.()|{}[\]]/g, '\\$&');
  }
  return new RegExp(`${out}$`);
}

export class VirtualFiles {
  private readonly call: HistoryCall;

  constructor(call: HistoryCall) {
    this.call = call;
  }

  private async history(cap: string, args: ToolArgs): Promise<unknown> {
    // `ctx.call` answers with the value and throws on failure; the history name stays in the message
    // so a caller can tell which unit and which capability refused.
    try {
      return await this.call(cap, args);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      throw new Error(`history.${cap}: ${why}`);
    }
  }

  private async load(path: string): Promise<StoredFile | null> {
    const value = record(await this.history('load', { unitId: unitId(fileParts(path)) }));
    const unit = record(value?.unit);
    if (unit === null) return null;
    const meta = record(unit.meta);
    if (meta === null || typeof meta.content !== 'string')
      throw new Error(`${path} is not a text file in history`);
    if (typeof unit.revision !== 'number' || typeof unit.updatedAt !== 'string')
      throw new Error(`history returned an unreadable unit for ${path}`);
    return { path, content: meta.content, revision: unit.revision, updatedAt: unit.updatedAt };
  }

  private async save(
    path: string,
    content: string,
    expectedRevision?: number,
  ): Promise<HistoryUnit> {
    const args: ToolArgs = { unitId: unitId(fileParts(path)), meta: { content } };
    if (expectedRevision !== undefined) args.expectedRevision = expectedRevision;
    const value = record(await this.history('save', args));
    const unit = record(value?.unit);
    if (unit === null || typeof unit.revision !== 'number' || typeof unit.updatedAt !== 'string')
      throw new Error(`history returned an unreadable unit after saving ${path}`);
    return unit as HistoryUnit;
  }

  private async paths(): Promise<string[]> {
    const value = record(await this.history('list', {}));
    const units = Array.isArray(value?.units) ? value.units : [];
    const paths: string[] = [];
    for (const entry of units) {
      const summary = record(entry);
      if (summary === null || typeof summary.unitId !== 'string') continue;
      const path = pathOfUnit(summary.unitId);
      if (path !== null) paths.push(path);
    }
    return paths.sort();
  }

  /** Every project name present in history (the first path segment). */
  async projects(): Promise<string[]> {
    const names = new Set<string>();
    for (const path of await this.paths()) names.add(path.split('/')[0] ?? '');
    return [...names].filter((name) => name !== '').sort();
  }

  /** The conventional entry for a project, or null when it has none of the usual files. */
  async entry(project: string): Promise<string | null> {
    const candidates = [
      'src/index.ts',
      'src/index.js',
      'src/index.mjs',
      'src/index.py',
      'index.ts',
      'index.js',
      'index.mjs',
      'index.py',
      'src/serve.ts',
      'src/serve.js',
      'serve.ts',
      'serve.js',
    ];
    for (const relative of candidates) {
      if ((await this.load(`${project}/${relative}`)) !== null) return `${project}/${relative}`;
    }
    // No conventional name: take the first runnable file in the project so the page still has a
    // Start button.
    const runnable = /\\.(?:ts|js|mjs|cjs|py)$/i;
    const paths = (await this.paths()).filter(
      (path) => path.startsWith(`${project}/`) && runnable.test(path),
    );
    return paths[0] ?? null;
  }

  /** Read one JSON history unit (the run registry), with the revision needed for a safe write. */
  async readState<T = unknown>(unitId: string): Promise<{ revision: number; value: T } | null> {
    const value = record(await this.history('load', { unitId }));
    const unit = record(value?.unit);
    if (unit === null) return null;
    return { revision: Number(unit.revision) || 0, value: unit.meta as T };
  }

  /** Write one JSON history unit, optionally refusing a write when it changed underneath us. */
  async saveState(unitId: string, meta: unknown, expectedRevision?: number): Promise<void> {
    const args: ToolArgs = { unitId, meta };
    if (expectedRevision !== undefined) args.expectedRevision = expectedRevision;
    await this.history('save', args);
  }

  /** The files under a directory, without loading their contents. */
  private async children(parts: string[]): Promise<{ dirs: string[]; files: string[] }> {
    const base = parts.join('/');
    const prefix = base === '' ? '' : `${base}/`;
    const dirs = new Set<string>();
    const files: string[] = [];
    for (const path of await this.paths()) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      if (rest === '') continue;
      const slash = rest.indexOf('/');
      if (slash >= 0) dirs.add(rest.slice(0, slash));
      else files.push(path);
    }
    return { dirs: [...dirs].sort(), files: files.sort() };
  }

  async read(args: ToolArgs): Promise<string> {
    const path = fileParts(text(args.path)).join('/');
    const file = await this.load(path);
    if (file === null) {
      const { dirs, files } = await this.children(pathParts(path));
      if (dirs.length > 0 || files.length > 0)
        throw new Error(`path wants a file: "${path}" is a directory — list it with list`);
      throw new Error(`path wants a file that exists: "${path}" is not in history`);
    }

    let body = file.content;
    const offset = typeof args.offset === 'number' ? args.offset : undefined;
    const limit = typeof args.limit === 'number' ? args.limit : undefined;
    if (offset !== undefined || limit !== undefined) {
      const lines = body.split('\n');
      const start = (offset ?? 1) - 1;
      const end = limit === undefined ? lines.length : start + limit;
      body = lines.slice(start, end).join('\n');
      if (end < lines.length)
        body += `\n… (${lines.length} lines in all; this stops at line ${end})`;
      return body;
    }
    if (bytes(body) > MAX_READ) {
      body = body.slice(0, MAX_READ);
      body += `\n… (${bytes(file.content)} bytes; only the first ${MAX_READ} were read)`;
    }
    return body;
  }

  async write(args: ToolArgs): Promise<string> {
    const path = fileParts(text(args.path)).join('/');
    if (typeof args.content !== 'string') throw new Error('content wants the whole file contents');
    const size = bytes(args.content);
    if (size > MAX_WRITE) throw new Error(`content is ${size} bytes, over the ${MAX_WRITE} limit`);
    await this.save(path, args.content);
    return `wrote ${path} (${size} bytes, ${args.content.split('\n').length} lines)`;
  }

  async delete(args: ToolArgs): Promise<string> {
    const parts = pathParts(text(args.path));
    const path = parts.join('/');
    const file = parts.length >= 2 ? await this.load(path) : null;
    if (file !== null) {
      await this.history('delete', { unitId: unitId(parts), expectedRevision: file.revision });
      return `deleted ${path}`;
    }

    // A directory is virtual: it exists only through the files below it. Delete those files
    // (one history mutation each) and leave no empty placeholder behind.
    const prefix = `${path}/`;
    const paths = (await this.paths()).filter((candidate) => candidate.startsWith(prefix));
    if (paths.length === 0)
      throw new Error(`path wants a file or directory that exists: "${path}" is not in history`);
    for (const candidate of paths) {
      const current = await this.load(candidate);
      if (current !== null)
        await this.history('delete', {
          unitId: unitId(fileParts(candidate)),
          expectedRevision: current.revision,
        });
    }
    return `deleted ${paths.length} file${paths.length === 1 ? '' : 's'} under ${path}`;
  }

  async edit(args: ToolArgs): Promise<string> {
    const path = fileParts(text(args.path)).join('/');
    const old = text(args.old);
    const replacement = text(args.new);
    if (old === '') throw new Error('edit needs the old text to replace (old cannot be empty)');
    const file = await this.load(path);
    if (file === null)
      throw new Error(`path wants a file that exists: "${path}" is not in history`);
    const hits = file.content.split(old).length - 1;
    if (hits === 0) throw new Error(`there is no such text in ${path}`);
    if (hits > 1 && args.replaceAll !== true)
      throw new Error(
        `old appears ${hits} times in ${path}: give more context, or pass replaceAll:true`,
      );
    const next =
      args.replaceAll === true
        ? file.content.split(old).join(replacement)
        : file.content.replace(old, replacement);
    const size = bytes(next);
    if (size > MAX_WRITE)
      throw new Error(`the result is ${size} bytes, over the ${MAX_WRITE} limit`);
    await this.save(path, next, file.revision);
    return `edited ${path} (${hits} replacement${hits === 1 ? '' : 's'})`;
  }

  async list(args: ToolArgs): Promise<string> {
    const parts = pathParts(text(args.path) || '.', true);
    if (parts.length >= 2 && (await this.load(parts.join('/'))) !== null)
      throw new Error(`path wants a directory: "${parts.join('/')}" is a file — read it with read`);
    const { dirs, files } = await this.children(parts);
    const base = parts.join('/');
    const rows: string[] = [];
    for (const dir of dirs.slice(0, MAX_LIST)) rows.push(`d ${dir}/`);
    for (const path of files.slice(0, MAX_LIST)) {
      const file = await this.load(path);
      rows.push(
        `f ${path.slice(base === '' ? 0 : base.length + 1)}  ${file === null ? 0 : bytes(file.content)}`,
      );
    }
    const total = dirs.length + files.length;
    if (total > MAX_LIST) rows.push(`… (${total - MAX_LIST} more)`);
    return rows.join('\n') || '(empty directory)';
  }

  async glob(args: ToolArgs): Promise<string> {
    const pattern = text(args.pattern);
    if (pattern === '') throw new Error('glob needs a pattern');
    const base = pathParts(text(args.path) || '.', true).join('/');
    const prefix = base === '' ? '' : `${base}/`;
    const match = globRegExp(pattern);
    const found: string[] = [];
    for (const path of await this.paths()) {
      if (!path.startsWith(prefix)) continue;
      if (match.test(path.slice(prefix.length))) found.push(path);
      if (found.length >= MAX_MATCHES) break;
    }
    return found.join('\n') || '(no matches)';
  }

  async grep(args: ToolArgs): Promise<string> {
    const pattern = text(args.pattern);
    if (pattern === '') throw new Error('grep needs a pattern');
    let test: RegExp;
    try {
      test = new RegExp(pattern);
    } catch (error) {
      throw new Error(
        `invalid regular expression: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const base = pathParts(text(args.path) || '.', true).join('/');
    const prefix = base === '' ? '' : `${base}/`;
    const filter = text(args.glob);
    const filterRe = filter === '' ? null : globRegExp(filter);
    const lines: string[] = [];
    let scanned = 0;
    for (const path of await this.paths()) {
      if (lines.length >= MAX_MATCHES || scanned >= MAX_FILES) break;
      if (!path.startsWith(prefix)) continue;
      const relative = path.slice(prefix.length);
      if (filterRe !== null && !filterRe.test(relative)) continue;
      const file = await this.load(path);
      if (file === null || bytes(file.content) > MAX_GREP_BYTES) continue;
      scanned += 1;
      file.content.split('\n').forEach((line, index) => {
        if (lines.length < MAX_MATCHES && test.test(line))
          lines.push(`${path}:${index + 1}: ${line}`);
      });
    }
    return lines.join('\n') || '(no matches)';
  }

  async tree(args: ToolArgs): Promise<string> {
    const parts = pathParts(text(args.path) || '.', true);
    if (parts.length >= 2 && (await this.load(parts.join('/'))) !== null)
      throw new Error(
        `path wants a directory: "${parts.join('/')}" is a file — read it with files-read`,
      );
    const depth = Math.min(Math.max(typeof args.depth === 'number' ? args.depth : 1, 1), 4);
    const entries = await this.treeEntries(parts, depth);
    return JSON.stringify({ path: parts.join('/') || '.', depth, entries, truncated: false });
  }

  private async treeEntries(parts: string[], depth: number): Promise<unknown[]> {
    const { dirs, files } = await this.children(parts);
    const base = parts.join('/');
    const entries: unknown[] = [];
    for (const dir of dirs) {
      const path = base === '' ? dir : `${base}/${dir}`;
      const entry: Record<string, unknown> = { name: dir, path, type: 'dir', size: 0, mtime: 0 };
      if (depth > 1) entry.children = await this.treeEntries(pathParts(path), depth - 1);
      entries.push(entry);
    }
    for (const path of files) {
      const file = await this.load(path);
      if (file === null) continue;
      entries.push({
        name: path.slice(base === '' ? 0 : base.length + 1),
        path,
        type: 'file',
        size: bytes(file.content),
        mtime: Date.parse(file.updatedAt),
      });
    }
    return entries;
  }

  async preview(args: ToolArgs): Promise<string> {
    const path = fileParts(text(args.path)).join('/');
    const file = await this.load(path);
    if (file === null) {
      const { dirs, files } = await this.children(pathParts(path));
      if (dirs.length > 0 || files.length > 0)
        throw new Error(`path wants a file: "${path}" is a directory — list it with files-tree`);
      throw new Error(`path wants a file that exists: "${path}" is not in history`);
    }
    const size = bytes(file.content);
    const head = {
      path,
      mime: mimeOf(path),
      size,
      mtime: Date.parse(file.updatedAt),
      revision: file.revision,
    };
    if (size > MAX_PREVIEW)
      return JSON.stringify({
        ok: false,
        kind: 'too-large',
        ...head,
        message: `not previewable: ${size} bytes is over the ${MAX_PREVIEW}-byte preview limit`,
      });
    return JSON.stringify({
      ok: true,
      kind: 'text',
      ...head,
      text: file.content,
      lines: file.content === '' ? 0 : file.content.split('\n').length,
    });
  }

  /** Write every file under one project to a directory; returns the project-relative paths. */
  async materialize(project: string, directory: string): Promise<string[]> {
    const parts = pathParts(project);
    if (parts.length !== 1) throw new Error(`project wants a node name, not ${project}`);
    const prefix = `${project}/`;
    const paths = (await this.paths()).filter((path) => path.startsWith(prefix));
    if (paths.length === 0) throw new Error(`project ${project} has no files in history`);
    const written: string[] = [];
    for (const path of paths) {
      const file = await this.load(path);
      if (file === null) continue;
      const relative = path.slice(prefix.length);
      const target = join(directory, relative);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, file.content, 'utf8');
      written.push(relative);
    }
    return written;
  }

  async saveFromPage(args: ToolArgs): Promise<string> {
    const path = fileParts(text(args.path)).join('/');
    if (typeof args.content !== 'string') throw new Error('content wants the whole file contents');
    const size = bytes(args.content);
    if (size > MAX_WRITE)
      return JSON.stringify({
        ok: false,
        kind: 'too-large',
        path,
        size,
        message: `${size} bytes is over the ${MAX_WRITE}-byte write limit`,
      });

    const current = await this.load(path);
    if (args.expectedRevision !== undefined) {
      if (
        typeof args.expectedRevision !== 'number' ||
        !Number.isSafeInteger(args.expectedRevision) ||
        args.expectedRevision < 1
      )
        throw new Error('expectedRevision wants the revision number files-read handed out');
      const expected = args.expectedRevision;
      if (current === null || current.revision !== expected)
        return JSON.stringify({
          ok: false,
          kind: 'conflict',
          path,
          revision: current?.revision ?? null,
          message:
            current === null
              ? `the file is gone, and the page started from revision ${expected}`
              : `the file changed since revision ${expected} (it is at ${current.revision}) — reload it, or save over it`,
        });
    }

    let saved: HistoryUnit;
    try {
      saved = await this.save(path, args.content, current?.revision);
    } catch (error) {
      return JSON.stringify({
        ok: false,
        kind: 'conflict',
        path,
        revision: (await this.load(path))?.revision ?? null,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    return JSON.stringify({
      ok: true,
      path,
      revision: saved.revision,
      size,
      mtime: Date.parse(saved.updatedAt),
    });
  }
}
