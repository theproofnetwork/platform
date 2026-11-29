import { expect, it } from 'vitest';
import { chromePath, openPage } from './chrome';

const base = process.env.WORKERS_URL;
const local = base && ['localhost', '127.0.0.1'].includes(new URL(base).hostname);
const hash = 'ab'.repeat(20);

it.skipIf(!local || !chromePath)(
  'I155-AC4: the create form prefills editable fields and labels what is optional',
  async () => {
    const signIn = await fetch(`${base}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: new URL(base!).origin },
      body: JSON.stringify({ email: 'dev@proofexchange.test', password: process.env.SEED_DEV_PASSWORD ?? '1234' }),
    });
    expect(signIn.status).toBe(200);
    const cookies = signIn.headers.getSetCookie();
    expect(cookies.length).toBeGreaterThan(0);
    const page = await openPage(`${base}/sign-in`);
    try {
      for (const cookie of cookies) {
        const [pair] = cookie.split(';');
        const separator = pair.indexOf('=');
        const { success } = await page.send('Network.setCookie', {
          url: base,
          name: pair.slice(0, separator),
          value: pair.slice(separator + 1),
        });
        expect(success).toBe(true);
      }
      await page.send('Page.navigate', { url: `${base}/create` });
      await expect
        .poll(() => page.evaluate(`document.querySelector('input[name="dueAt"]')?.value ?? ''`), { timeout: 15000 })
        .toBeTruthy();
      const fields = await page.evaluate<{
        commit: string;
        module: string;
        title: string;
        overriddenTitle: string;
        date: string;
        expectedDate: string;
        labels: string[];
        required: boolean[];
        optional: boolean[];
      }>(`(async () => {
      const form = document.querySelector('form[aria-label="Open a market"]');
      const input = (name) => form.querySelector('input[name="' + name + '"]');
      const field = (text) => [...form.querySelectorAll('label')]
        .find(label => label.textContent.includes(text)).querySelector('input');
      const set = async (element, value) => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(element, value);
        element.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise(resolve => requestAnimationFrame(resolve));
      };
      const module = field('Module (required)');
      const theorem = field('Theorem (required)');
      await set(input('repository'), ${JSON.stringify(`https://github.com/me/statements/blob/${hash}/Stmts/Twins.lean#L10`)});
      await set(theorem, 'Stmts.Twins.infinitely_many');
      const result = { commit: input('commit').value, module: module.value, title: input('title').value };
      await set(input('title'), 'My custom title');
      await set(theorem, 'Stmts.Twins.other');
      [...form.querySelectorAll('button')].find(b => b.textContent.trim() === '30 days').click();
      await new Promise(resolve => requestAnimationFrame(resolve));
      const date = new Date();
      date.setDate(date.getDate() + 30);
      const pad = (n) => String(n).padStart(2, '0');
      return {
        ...result, overriddenTitle: input('title').value,
        date: input('dueAt').value,
        expectedDate: date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + 'T23:59',
        labels: [...form.querySelectorAll('label')].map(x => x.textContent),
        required: [input('repository'),input('commit'),module,theorem,input('title'),input('dueAt')].map(x => x.required),
        optional: [input('slug'),form.querySelector('textarea[aria-label="Description (optional)"]')].map(x => !x.required),
      };
    })()`);
      expect(fields).toMatchObject({
        commit: hash,
        module: 'Stmts.Twins',
        title: 'Infinitely many',
        overriddenTitle: 'My custom title',
      });
      expect(fields.date).toBe(fields.expectedDate);
      expect(fields.required).toEqual([true, true, true, true, true, true]);
      expect(fields.optional).toEqual([true, true]);
      expect(fields.labels).toEqual(
        expect.arrayContaining([expect.stringContaining('Commit hash (required)'), 'URL slug (optional)']),
      );
    } finally {
      await page.close();
    }
  },
  45_000,
);
