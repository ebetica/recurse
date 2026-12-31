// Use the instance's saved theme even from a command outside the server.
import { statePaths } from "./state_paths";
import { readTheme } from "./themes";
export {
  defaultThemeCss,
  MAX_THEME_CSS_LENGTH,
  type ThemePalette,
} from "./themes";
export { FONT_SANS, FONT_MONO } from "./themes/index";

export const currentTheme = () =>
  readTheme(statePaths(process.env, process.cwd()).THEMES_FILE);
