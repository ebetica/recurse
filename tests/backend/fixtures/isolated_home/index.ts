// Points HOME at an empty private directory for the importing test process, so
// the host user's ~/.agents/skills and other profile files never leak into
// prompts or skill lists. Import it before anything that reads HOME.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.HOME = mkdtempSync(join(tmpdir(), "recurse-test-home-"));
