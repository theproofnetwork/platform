import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: () => {} }) }));

const { OperatorActions } = await import('@/app/submissions/[id]/OperatorActions');

describe('the operator control on a stalled submission (issue #109)', () => {
  it('issue #109 offers retry and give up to admins', () => {
    const html = renderToStaticMarkup(createElement(OperatorActions, { id: 'x' }));
    expect(html).toContain('>Retry<');
    expect(html).toContain('>Give up<');
    expect(html).toContain('Only admins see this.');
  });
});
