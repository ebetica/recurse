// File-tool path variables. Recurse data lives on home: there $CHAT_DATA_DIR
// expands to home's data folder; elsewhere it is refused with a hint to pass
// environment: "<home>". $RECURSE_AGENT_TMPDIR is the target's scratch (as
// bash there); no other leading variable becomes a literal `$...` folder.
import { LOCAL_ENVIRONMENT } from "../../../environments";

export interface HomeData {
  /** The environment holding the data folder. */
  label: string;
  /** Home's data folder; null while a remote home has never connected. */
  dataDir: string | null;
  /** The agent's scratch folder on environment `label`; undefined before it connects. */
  tmpOn(label: string): string | undefined;
}

const HOME_VARIABLE =
  /\$(?:(CHAT_DATA_DIR|RECURSE_AGENT_TMPDIR)\b|\{(CHAT_DATA_DIR|RECURSE_AGENT_TMPDIR)\})/g;
const LEADING_VARIABLE = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)/;

/** Path argument `raw` of a call on environment `target`, expanded. Throws a refusal. */
export function expandPath(raw: string, target: string, home: HomeData) {
  if (raw.includes("\0")) throw new Error("path contains a NUL byte");
  const onHome = target === home.label;
  if (!onHome && /^\$(CHAT_DATA_DIR\b|\{CHAT_DATA_DIR\})/.test(raw))
    throw new Error(
      `Recurse data is on the ${home.label} environment; pass environment: "${home.label}"`,
    );
  const path = raw.replace(
    HOME_VARIABLE,
    (match, name: string | undefined, braced: string | undefined) => {
      const data = (name ?? braced) === "CHAT_DATA_DIR";
      if (data && !onHome) return match;
      const value = data ? home.dataDir : home.tmpOn(target);
      if (!value)
        throw new Error(
          `$${name ?? braced} is unknown: the ${target} environment has not connected yet`,
        );
      return value;
    },
  );
  const unexpanded = LEADING_VARIABLE.exec(path);
  // This server's own environment keeps expanding its other variables.
  if (unexpanded && !onHome && target !== LOCAL_ENVIRONMENT)
    throw new Error(
      `unknown variable $${unexpanded[1]} in path; on another environment file tools expand only $RECURSE_AGENT_TMPDIR`,
    );
  return path;
}
