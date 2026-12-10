import { runBrowserTests, type BrowserTest } from "./harness";
import { startRemoteWorld } from "./remote_sidebar/world";
import { createAtLevelSix, newRemoteAgents } from "./remote_sidebar/new_agent";
import {
  hostileRemoteTitle,
  remoteClearAndDelete,
  remoteKeyboardStop,
  remoteMedia,
  remoteMention,
  remoteModelAndAttachments,
  remoteRenameAndTakeOver,
  remoteSafety,
  stalledDiscovery,
} from "./remote_sidebar/actions";
import { remoteSettings } from "./remote_sidebar/settings";
import {
  revokedKeyInHome,
  revokeIncomingHomes,
} from "./remote_sidebar/revocation";
import { legacyRemoteIsIncompatible } from "./remote_sidebar/legacy_remote";

export const tests: BrowserTest[] = [
  // Regression: #4057 a send whose reply rows arrived before its response rendered the message twice; #3673 an identical remote snapshot repaints the safety-off badge a failed toggle cleared on a row that is no longer open; #3445 a failed remote listing keeps the linked remote; #3112 cancel stalled discovery bodies after headers; #3067 keep the remote Stop generation live until cancellation. (also Feature #2702 connected agents support the home's operator actions, including safety, take-over, clear and delete, without exposing home failures; #2793 remote sends work through ingresses that reject chunked bodies; #2729 the optimistic Queued status bar precedes keyboard Stop; #3002 remote sections, tags and tag actions.)
  async function test_remote_sidebar(browser, base) {
    const world = await startRemoteWorld(browser, base);
    try {
      await createAtLevelSix(world);
      await newRemoteAgents(world);
      await remoteMention(world);
      await hostileRemoteTitle(world);
      await remoteSafety(world);
      await stalledDiscovery(world);
      await remoteMedia(world);
      await remoteModelAndAttachments(world);
      await remoteRenameAndTakeOver(world);
      await remoteClearAndDelete(world);
      await remoteKeyboardStop(world);
      await remoteSettings(world);
      await revokeIncomingHomes(world);
      await revokedKeyInHome(world);
      await legacyRemoteIsIncompatible(world);
    } finally {
      await world.close();
    }
  },
];

if (import.meta.main) await runBrowserTests([["remote-sidebar", tests]]);
