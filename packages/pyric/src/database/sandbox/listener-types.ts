import type { AuthState } from 'pyric/sandbox';
import type { ListenerOwner } from '../../sandbox/types/events.js';
import type { JsonValue } from './data-tree.js';
import type { Priority, QueryRow, QuerySpec } from './query.js';
import type { PriorityRecord } from './priority-state.js';

export interface ValueListenerSnapshot {
  val: JsonValue;
  exists: boolean;
  key: string | null;
  rows?: QueryRow[];
  priorities?: PriorityRecord;
}

export interface ValueListener {
  id: string;
  auth: AuthState;
  cb: (snap: ValueListenerSnapshot) => void;
  path: string;
  cancelCallback?: (error: Error) => void;
  onCanceled?: () => void;
  query?: QuerySpec;
  lastWindow?: QueryRow[];
  lastValue?: JsonValue;
  lastPriorityState?: string;
  /** Attached through the admin SDK, which bypasses rules. */
  admin?: boolean;
  /** Owners recorded on this listener's `attach` event. */
  owners?: ListenerOwner[];
  /** Optional client event kind when proxied by the served worker host. */
  event?: 'value' | 'child_added' | 'child_changed' | 'child_removed' | 'child_moved';
  /** Client handle identity used to scope optimistic pending writes. */
  client?: object;
}

/** One child event. A removed child carries the priorities it had, since the tree no longer holds them. */
export interface ChildEventSnapshot {
  key: string;
  val: JsonValue;
  previousChildName: string | null;
  priorities?: PriorityRecord;
}

/** Direct children of a parent path with each child's value and own priority. */
export type PlainChildStates = Map<string, { val: JsonValue; priority: Priority }>;

export interface ChildListener {
  id: string;
  auth: AuthState;
  event: 'child_added' | 'child_changed' | 'child_removed' | 'child_moved';
  path: string;
  cb: (snap: ChildEventSnapshot) => void;
  cancelCallback?: (error: Error) => void;
  onCanceled?: () => void;
  spec?: QuerySpec;
  lastWindow?: QueryRow[];
  /** Direct children last delivered to or seen by this plain child listener. */
  lastChildren?: PlainChildStates;
  /** The priorities at and below `path` when `lastWindow` or `lastChildren` was taken. */
  lastPriorities?: PriorityRecord;
  /** Attached through the admin SDK, which bypasses rules. */
  admin?: boolean;
  /** Client handle identity used to scope optimistic pending writes. */
  client?: object;
}

/** Each listened parent before a write: its children's values and own
 *  priorities, by key, and every priority at and below it. */
export type ChildParentSnapshot = Map<string, {
  children: PlainChildStates;
  priorities: PriorityRecord;
}>;
