// Install JSDOM globals before importing React or RTL.
import { JSDOM } from 'jsdom';
const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
  pretendToBeVisual: true,
});
const g = globalThis as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
g.HTMLElement = dom.window.HTMLElement;
g.Element = dom.window.Element;
g.Node = dom.window.Node;
g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
g.IS_REACT_ACT_ENVIRONMENT = true;

import { afterEach, describe, expect, it, mock } from 'bun:test';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { Fold } from '../../src/agents/Fold.js';

afterEach(() => cleanup());

describe('Fold', () => {
  it('preserves uncontrolled open state across parent re-renders in React 19', () => {
    const view = render(
      <Fold header="Details" defaultOpen={false}>
        <p>Body v1</p>
      </Fold>,
    );
    const details = view.container.querySelector('details') as HTMLDetailsElement;
    expect(details.open).toBe(false);

    act(() => {
      details.open = true;
      fireEvent(details, new dom.window.Event('toggle'));
    });
    expect(details.open).toBe(true);

    view.rerender(
      <Fold header="Details" defaultOpen={false}>
        <p>Body v2</p>
      </Fold>,
    );
    expect(details.open).toBe(true);
    expect(view.container.textContent).toContain('Body v2');
  });

  it('supports controlled open and onOpenChange props', () => {
    const onOpenChange = mock(() => {});
    const view = render(
      <Fold header="Controlled" open={false} onOpenChange={onOpenChange}>
        <p>Hidden</p>
      </Fold>,
    );
    const details = view.container.querySelector('details') as HTMLDetailsElement;
    expect(details.open).toBe(false);

    act(() => {
      details.open = true;
      fireEvent(details, new dom.window.Event('toggle'));
    });
    expect(onOpenChange).toHaveBeenCalledWith(true);

    view.rerender(
      <Fold header="Controlled" open={true} onOpenChange={onOpenChange}>
        <p>Visible</p>
      </Fold>,
    );
    expect(details.open).toBe(true);
  });
});
