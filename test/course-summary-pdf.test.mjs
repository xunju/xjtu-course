import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateSummaryArtifacts } from '../src/course/course-summary.js';

test('course summary can optionally render per-chapter and course PDF notes', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'xjtu-summary-pdf-'));
  try {
    const courseFile = join(root, 'course.json');
    await writeFile(courseFile, JSON.stringify({
      title: '计算神经工程',
      chapters: [{ chapter: '第一节', directory: '01-第一节', pages: [{ slideId: 's1', firstSeen: 1, occurrences: [1], ocrText: '神经元模型' }] }],
    }), 'utf8');
    const result = await generateSummaryArtifacts(courseFile, { outputDir: join(root, 'notes'), includePdf: true });
    assert.ok(result.pdf?.endsWith('course-summary.pdf'));
    assert.equal(result.entries.length, 1);
    assert.ok(result.entries[0].pdfPath?.endsWith('summary.pdf'));
    for (const path of [result.pdf, result.entries[0].pdfPath]) {
      const bytes = await readFile(path);
      assert.equal(bytes.subarray(0, 4).toString('ascii'), '%PDF');
    }
    assert.match(await readFile(result.index, 'utf8'), /\(01-第一节\/summary\.pdf\)/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
