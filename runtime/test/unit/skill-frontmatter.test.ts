import test from 'node:test';
import assert from 'node:assert/strict';
import { readFrontmatterScalar } from '../../src/skills/resolve.js';
import { parseSkillContent } from '../../src/skills/index.js';

test('frontmatter: folded block scalar joins lines', () => {
  const block = 'name: pdf\ndescription: >\n  Extract text\n  from PDFs.\nversion: 1';
  assert.equal(readFrontmatterScalar(block, 'description'), 'Extract text from PDFs.');
  assert.equal(readFrontmatterScalar(block, 'version'), '1');
});

test('frontmatter: literal block keeps newlines; chomping indicator accepted', () => {
  const block = 'description: |-\n  line one\n  line two\nname: x';
  assert.equal(readFrontmatterScalar(block, 'description'), 'line one\nline two');
});

test('frontmatter: plain and quoted single-line values', () => {
  assert.equal(readFrontmatterScalar('description: "Hello world"', 'description'), 'Hello world');
  assert.equal(readFrontmatterScalar('description: plain text\n  continued', 'description'), 'plain text continued');
  assert.equal(readFrontmatterScalar('name: a', 'description'), undefined);
});

test('parseSkillContent reads multi-line descriptions', () => {
  const md = '---\nname: art\ndescription: >\n  Makes art\n  with code.\n---\n# Body';
  assert.deepEqual(parseSkillContent(md), { name: 'art', description: 'Makes art with code.' });
});
