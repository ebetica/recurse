// Who has an agent's chat open now, from the header each visible tab adds to
// the version check it already makes. Kept in memory only, and never access:
// a guest sees only people viewing agents its link covers.
import { guestName, inScope } from "../auth";
import { validBackendLabel } from "../shared/backend_label";
import { VIEWING_HEADER, type PersonHere } from "../shared/presence";
import { guestOf, personOf } from "./request";
import { agentMarked, isOwner } from "./request_auth";
import type { Exchange } from "./router";

const VIEWING =
  /^([a-f0-9]{16})(?: ((?:([^/ ]+)\/)?[A-Za-z0-9][A-Za-z0-9_-]{0,127}))?$/;
/** Two missed five-second checks. */
const EXPIRE_MS = 12_000;
const GUEST_TABS = 200;
const RECENT_NAMES = 8;

interface Tab {
  person: string;
  name: string;
  guest: boolean;
  agent: string;
  seen: number;
}

export class Presence {
  private readonly tabs = new Map<string, Tab>();
  private readonly names = new Set<string>();

  constructor(private readonly load: Parameters<typeof inScope>[2]) {}

  /** Records the tab making this request and returns the other people here. */
  check(ex: Exchange): PersonHere[] {
    const guest = guestOf(ex);
    const [, tab, agent, remote] =
      VIEWING.exec(ex.request.headers.get(VIEWING_HEADER) ?? "") ?? [];
    if (remote !== undefined && !validBackendLabel(remote)) return [];
    if (!tab || !(guest || (isOwner(ex) && !agentMarked(ex)))) return [];
    const now = Date.now();
    for (const [id, held] of this.tabs)
      if (now - held.seen > EXPIRE_MS) this.tabs.delete(id);
    const covered = new Map<string, boolean>();
    const covers = (id: string) => {
      if (!guest) return true;
      let known = covered.get(id);
      if (known === undefined)
        covered.set(id, (known = inScope(guest.link.scope, id, this.load)));
      return known;
    };
    // Never the sign-in proxy's login: other guests see this name.
    const name = personOf(ex) ?? (guest ? guestName(guest.guest_id) : null);
    if (!guest && name !== null) this.remember(name);
    const person = guest ? `guest ${guest.guest_id}` : `owner ${name ?? ""}`;
    const id = `${person} ${tab}`;
    this.tabs.delete(id);
    if (agent && covers(agent) && !(guest && this.guestTabs() >= GUEST_TABS))
      this.tabs.set(id, {
        person,
        name: name ?? "Owner",
        guest: guest !== null,
        agent,
        seen: now,
      });
    const people = new Map<string, PersonHere>();
    for (const held of this.tabs.values()) {
      if (held.person === person || !covers(held.agent)) continue;
      const here = people.get(held.person) ?? {
        name: held.name,
        ...(held.guest ? { guest: true as const } : {}),
        agents: [],
      };
      if (!here.agents.includes(held.agent)) here.agents.push(held.agent);
      people.set(held.person, here);
    }
    for (const here of people.values()) here.agents.sort();
    return [...people.entries()]
      .sort(
        ([a, x], [b, y]) => x.name.localeCompare(y.name) || (a < b ? -1 : 1),
      )
      .map(([, here]) => here);
  }

  /** Names owners have used since the server started, latest first. */
  recentNames(): string[] {
    return [...this.names].reverse();
  }

  private remember(name: string): void {
    this.names.delete(name);
    this.names.add(name);
    if (this.names.size > RECENT_NAMES)
      this.names.delete(this.names.values().next().value!);
  }

  private guestTabs(): number {
    let count = 0;
    for (const held of this.tabs.values()) if (held.guest) count += 1;
    return count;
  }
}
