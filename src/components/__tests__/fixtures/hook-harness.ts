/**
 * A DOM-free harness for function components (the repo has no jsdom): a test
 * mocks `react`'s hooks with `hooks` below, calls the component as a function
 * and reads the element tree it returns. Event handlers are called straight
 * from the elements' props; child components are never rendered, only walked
 * through their `children`.
 *
 *   vi.mock('react', async (importOriginal) => {
 *     const actual = await importOriginal<typeof import('react')>();
 *     const { hooks } = await import('@/components/__tests__/fixtures/hook-harness');
 *     return { ...actual, ...hooks, default: { ...actual, ...hooks } };
 *   });
 */

type Deps = readonly unknown[] | undefined;

interface StateSlot { value: unknown; set: (next: unknown) => void }
interface MemoSlot { value: unknown; deps: Deps }
interface EffectSlot { deps: Deps; fn?: () => unknown; cleanup?: () => void }

let active: Harness<never> | null = null;

function changed(prev: Deps, next: Deps): boolean {
  if (!prev || !next || prev.length !== next.length) return true;
  return next.some((value, i) => !Object.is(value, prev[i]));
}

function current(): Harness<never> {
  if (!active) throw new Error('hook called outside a harness render');
  return active;
}

export class Harness<P> {
  private slots: unknown[] = [];
  private cursor = 0;
  private effects: EffectSlot[] = [];
  private dirty = false;
  tree: unknown = null;

  constructor(private readonly component: (props: P) => unknown, public props: P) {}

  /** Renders, runs the effects that changed, and renders again until no state changes */
  render(): this {
    for (let pass = 0; pass < 50; pass++) {
      this.dirty = false;
      this.cursor = 0;
      this.effects = [];
      active = this as unknown as Harness<never>;
      try {
        this.tree = this.component(this.props);
      } finally {
        active = null;
      }
      for (const effect of this.effects) {
        effect.cleanup?.();
        const cleanup = effect.fn!();
        effect.cleanup = typeof cleanup === 'function' ? (cleanup as () => void) : undefined;
      }
      if (!this.dirty) return this;
    }
    throw new Error('the component kept changing state');
  }

  /** Calls an event handler, then renders what it changed */
  act(fn: () => unknown): this {
    fn();
    return this.render();
  }

  /** Lets pending promises (fetches in effects) settle, rendering after each round */
  async settle(): Promise<this> {
    for (let round = 0; round < 20; round++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!this.dirty) return this;
      this.render();
    }
    throw new Error('the component did not settle');
  }

  slot<T>(create: () => T): T {
    const i = this.cursor++;
    if (i >= this.slots.length) this.slots.push(create());
    return this.slots[i] as T;
  }

  markDirty(): void {
    this.dirty = true;
  }

  queueEffect(effect: EffectSlot): void {
    this.effects.push(effect);
  }
}

function useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
  const harness = current();
  const slot = harness.slot<StateSlot>(() => {
    const s: StateSlot = {
      value: typeof initial === 'function' ? (initial as () => T)() : initial,
      set: (next) => {
        const value = typeof next === 'function' ? (next as (prev: unknown) => unknown)(s.value) : next;
        if (Object.is(value, s.value)) return;
        s.value = value;
        harness.markDirty();
      },
    };
    return s;
  });
  return [slot.value as T, slot.set as (next: T | ((prev: T) => T)) => void];
}

function memo<T>(fn: () => T, deps: Deps): T {
  const slot = current().slot<MemoSlot>(() => ({ value: undefined, deps: undefined }));
  if (!slot.deps || changed(slot.deps, deps)) {
    slot.value = fn();
    slot.deps = deps ?? [];
  }
  return slot.value as T;
}

function useMemo<T>(fn: () => T, deps: Deps): T {
  return memo(fn, deps);
}

function useCallback<T>(fn: T, deps: Deps): T {
  return memo(() => fn, deps);
}

function useEffect(fn: () => unknown, deps?: Deps): void {
  const harness = current();
  const slot = harness.slot<EffectSlot & { ran?: boolean }>(() => ({ deps: undefined }));
  if (!slot.ran || changed(slot.deps, deps)) {
    slot.ran = true;
    slot.deps = deps;
    slot.fn = fn;
    harness.queueEffect(slot);
  }
}

function useRef<T>(initial: T): { current: T } {
  return current().slot(() => ({ current: initial }));
}

export const hooks = { useState, useMemo, useCallback, useEffect, useLayoutEffect: useEffect, useRef };

interface ElementLike {
  type: unknown;
  key: string | null;
  props: Record<string, unknown> & { children?: unknown };
}

function isElement(node: unknown): node is ElementLike {
  return typeof node === 'object' && node !== null && 'type' in node && 'props' in node;
}

/** Every element in the tree, depth first (children only: child components aren't rendered) */
export function allElements(node: unknown, out: ElementLike[] = []): ElementLike[] {
  if (Array.isArray(node)) {
    for (const child of node) allElements(child, out);
  } else if (isElement(node)) {
    out.push(node);
    allElements(node.props.children, out);
  }
  return out;
}

export function findAll(node: unknown, match: (el: ElementLike) => boolean): ElementLike[] {
  return allElements(node).filter(match);
}

export function find(node: unknown, match: (el: ElementLike) => boolean, what = 'element'): ElementLike {
  const found = findAll(node, match);
  if (found.length !== 1) throw new Error(`expected one ${what}, found ${found.length}`);
  return found[0];
}

/** The text a subtree shows from its own children (strings and numbers) */
export function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (isElement(node)) return textOf(node.props.children);
  return '';
}

export type { ElementLike };
