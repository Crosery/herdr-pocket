import assert from 'node:assert/strict';
import test from 'node:test';
import * as media from '../src/lib/documentMedia.ts';

test('fallback thumbnails only scan prose, not Markdown images, HTML images, reference definitions or examples', () => {
  const body = ['![a [b]](/tmp/dup.png)', '<img src="/tmp/dup2.png">', '```sh', 'cat /tmp/code.png', '```',
    '![image][ref]', '[ref]: /tmp/dup3.png', '`![bad](/tmp/dup4.png)`', 'see /tmp/ok.png', 'and `/tmp/path.png`'].join('\n');
  assert.deepEqual(media.thumbnailProse(body).match(/\/tmp\/\w+\.png/g), ['/tmp/ok.png', '/tmp/path.png']);
});
test('opening a Markdown illustration preserves the reading surface, while source links still navigate to lines', () => {
  const doc = media.resolveDocumentLink('chart.png', 'docs')!;
  assert.equal(media.isDocumentIllustration(doc), true);
  assert.equal(media.isDocumentIllustration(media.resolveDocumentLink('page.html', 'docs')!), false);
  assert.equal(media.resolveDocumentLink('main.ts:42', 'docs')?.lineStart, 42);
  assert.equal(media.resolveDocumentLink('javascript:42', 'docs'), null);
});
