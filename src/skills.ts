import { readdirSync, readFileSync, realpathSync, statSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface SkillEntry {
  id: string;
  name: string;
  description?: string;
  path: string;
  directory: string;
  content: string;
}

/**
 * Precedence-ordered skill roots (workspace-local overrides user-global).
 * Matches OpenCode v2's native `.opencode/skill(s)` and compatibility
 * `.agents/skills` + `.claude/skills` locations.
 */
export function skillRoots(directory: string): string[] {
  const home = homedir();
  return [
    join(directory, '.opencode', 'skill'),
    join(directory, '.opencode', 'skills'),
    join(directory, '.agents', 'skills'),
    join(directory, '.claude', 'skills'),
    join(home, '.config', 'opencode', 'skill'),
    join(home, '.config', 'opencode', 'skills'),
    join(home, '.agents', 'skills'),
    join(home, '.claude', 'skills'),
  ];
}

function isDirectoryEntry(root: string, entry: Dirent): boolean {
  if (entry.isDirectory()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return statSync(join(root, entry.name)).isDirectory();
  } catch {
    return false;
  }
}

function parseSkill(id: string, directory: string, file: string, raw: string): SkillEntry {
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n)?/.exec(raw);
  const frontmatter = front?.[1] ?? '';
  // Frontmatter values may be single-line (`name: x`) or YAML folded blocks
  // (`description: >` then indented lines), which real skills use. Parse both:
  // `>` folds indented lines with spaces and `|` preserves newlines.
  const pick = (key: string): string | undefined => {
    const lines = frontmatter.split(/\r?\n/);
    const start = lines.findIndex((line) => line.startsWith(`${key}:`));
    if (start < 0) return undefined;
    const inline = lines[start]!.slice(key.length + 1).trim();
    if (inline && inline !== '>' && inline !== '|') return inline;
    const block: string[] = [];
    for (const line of lines.slice(start + 1)) {
      if (line.startsWith('  ') || line.startsWith('\t')) block.push(line.trim());
      else break;
    }
    if (block.length === 0) return inline || undefined;
    return inline === '|' ? block.join('\n') : block.join(' ');
  };
  const description = pick('description');
  return {
    id,
    name: pick('name') ?? id,
    ...(description ? { description } : {}),
    path: file,
    directory,
    content: raw.slice(front?.[0]?.length ?? 0),
  };
}

/**
 * Scan all configured skill roots in deterministic precedence order, following
 * directory symlinks, ignoring broken symlinks, and deduplicating by both
 * canonical SKILL.md path (fallback to raw path) and skill id.
 */
export function discoverSkills(directory: string): SkillEntry[] {
  const skills: SkillEntry[] = [];
  const seenFiles = new Set<string>();
  const seenIds = new Set<string>();
  for (const root of skillRoots(directory)) {
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!isDirectoryEntry(root, entry)) continue;
      if (seenIds.has(entry.name)) continue;
      const skillDir = join(root, entry.name);
      const file = join(skillDir, 'SKILL.md');
      let raw: string;
      try {
        raw = readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      let realFile = file;
      try {
        realFile = realpathSync(file);
      } catch {
        // Fall back to the logical path if canonical resolution fails.
      }
      if (seenFiles.has(realFile)) continue;
      seenFiles.add(realFile);
      seenIds.add(entry.name);
      skills.push(parseSkill(entry.name, skillDir, file, raw));
    }
  }
  return skills;
}

/**
 * Format a discovered skill into OpenCode's official toModelOutput `<skill_content>`
 * envelope (body, base directory note, and up to ten sampled sibling files).
 */
export function formatSkillBlock(skill: SkillEntry): { type: 'text'; text: string } {
  const files: string[] = [];
  try {
    files.push(
      ...readdirSync(skill.directory, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name !== 'SKILL.md')
        .map((entry) => join(skill.directory, entry.name))
        .sort()
        .slice(0, 10),
    );
  } catch {
    // no siblings to list
  }
  return {
    type: 'text',
    text: [
      `<skill_content name="${skill.id}">`,
      `# Skill: ${skill.id}`,
      '',
      skill.content.trim(),
      '',
      `Base directory for this skill: ${skill.directory}`,
      'Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.',
      'Note: file list is sampled.',
      '',
      '<skill_files>',
      ...files.map((f) => `<file>${f}</file>`),
      '</skill_files>',
      '</skill_content>',
    ].join('\n'),
  };
}
