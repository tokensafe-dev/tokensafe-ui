import { describe, it, expect } from 'vitest';
import {
  defineComponent,
  z,
  h,
  mount,
  bind,
  signal,
  renderToString,
  Link,
  BridgeBroker,
} from '../src/index.js';

describe('Two-Way Form Binding (bind)', () => {
  const FormView = defineComponent({
    id: 'form-view',
    state: {
      username: z.string().default('Alice'),
      newsletter: z.boolean().default(false),
    },
    actions: {
      setUsername: (s, username: string) => ({ ...s, username }),
      setNewsletter: (s, newsletter: boolean) => ({ ...s, newsletter }),
    },
    render: ({ state, emit }) =>
      h(
        'form',
        null,
        h('input', {
          'data-agent-id': 'form-view:input-username',
          type: 'text',
          ...bind(emit.setUsername, state.username),
        }),
        h('input', {
          'data-agent-id': 'form-view:checkbox-newsletter',
          type: 'checkbox',
          ...bind(emit.setNewsletter, state.newsletter),
        })
      ),
  });

  it('binds text input value and dispatches action on input event', () => {
    const instance = FormView();
    const container = document.createElement('div');
    mount(instance, container);

    const input = container.querySelector(
      '[data-agent-id="form-view:input-username"]'
    ) as HTMLInputElement;
    expect(input.value).toBe('Alice');

    // Simulate input change
    input.value = 'Bob';
    input.dispatchEvent(new Event('input'));

    expect(instance.state.username).toBe('Bob');
  });

  it('binds checkbox checked state and dispatches action on change event', () => {
    const instance = FormView();
    const container = document.createElement('div');
    mount(instance, container);

    const checkbox = container.querySelector(
      '[data-agent-id="form-view:checkbox-newsletter"]'
    ) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    // Simulate checkbox toggle
    checkbox.checked = true;
    checkbox.dispatchEvent(new Event('change'));

    expect(instance.state.newsletter).toBe(true);
  });

  it('binds directly to a raw reactive Signal', () => {
    const countSig = signal('Initial Text');
    const binding = bind(countSig);

    expect(binding.value).toBe('Initial Text');

    // Simulate input handler
    binding.onInput?.({ target: { value: 'Updated Text' } });
    expect(countSig.value).toBe('Updated Text');
  });

  it('supports ref callbacks and dangerouslySetInnerHTML', () => {
    let capturedEl: HTMLElement | null = null;
    const TestComponent = defineComponent({
      id: 'test-ref-html',
      state: {},
      render: () =>
        h(
          'div',
          { class: 'container' },
          h('div', {
            ref: (el: HTMLElement) => {
              capturedEl = el;
            },
            dangerouslySetInnerHTML: { __html: '<strong>Formatted HTML</strong>' },
          })
        ),
    });

    const inst = TestComponent();
    const container = document.createElement('div');
    mount(inst, container);

    expect(capturedEl).not.toBeNull();
    expect(capturedEl?.innerHTML).toBe('<strong>Formatted HTML</strong>');
  });

  it('escapes serialized SSR state, strips unsafe props/URLs, and caps BridgeBroker sessions', () => {
    const XssComponent = defineComponent({
      id: 'xss-ssr',
      state: {
        payload: z.string().default('</script><script>alert(1)</script>\u2028'),
      },
      render: () =>
        h(
          'div',
          {
            ONCLICK: 'alert(1)',
            href: 'javascript:alert(2)',
            innerHTML: '<img src=x onerror=alert(3)>',
          },
          Link({ href: 'javascript:alert(4)', children: 'Bad' }),
        ),
    });
    const html = renderToString(XssComponent());
    expect(html).not.toContain('</script><script>');
    expect(html).toContain('\\u003c/script\\u003e');
    expect(html.toLowerCase()).not.toContain('onclick=');
    expect(html.toLowerCase()).not.toContain('javascript:');
    expect(html).not.toContain('<img src=x');

    let el: HTMLElement | null = null;
    const SafeDom = defineComponent({
      id: 'safe-dom',
      state: {},
      render: () =>
        h('a', {
          ref: (node: HTMLElement) => {
            el = node;
          },
          href: 'javascript:alert(5)',
          innerHTML: '<svg onload=alert(6)>',
        }),
    });
    const host = document.createElement('div');
    mount(SafeDom(), host);
    expect(el).not.toBeNull();
    expect(el!.getAttribute('href')).toBeNull();
    expect(el!.innerHTML).toBe('');

    const broker = new BridgeBroker();
    const first = broker.register('http://localhost/1', 'One');
    for (let i = 0; i < 69; i += 1) {
      broker.register(`http://localhost/${i + 2}`, `Page ${i + 2}`);
    }
    expect(broker.size()).toBe(64);
    expect(broker.authenticate(first.sessionId, first.token)).toBeUndefined();
  });
});
