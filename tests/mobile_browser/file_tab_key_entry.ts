import "../../web/app.js";
import { FileTabs, paneList } from "../../web/panes/index.js";
export const tabs = new FileTabs(new Set(), () => false, paneList([]));
