// Action order is part of the tool definition and of permission refusals.

// Permission group, address, field and (where ambiguous) operation.
export const actions = {
  list_remotes: ["read", "/remotes"],
  list_environments: ["read", "/environments"],
  levels: ["read", "effort-levels"],
  themes: ["read", "theme"],
  sidebar_script: ["read", "sidebar"],
  list_permissions: ["read", "permissions"],
  set_name: ["appearance", "branding", "name"],
  reset_name: ["appearance", "branding", "name", "reset"],
  set_icon: ["appearance", "branding", "icon"],
  reset_icon: ["appearance", "branding", "icon", "reset"],
  select_theme: ["appearance", "theme", "theme"],
  add_theme: ["appearance", "theme", "custom"],
  remove_theme: ["appearance", "theme", "custom", "reset"],
  share_link: ["share", "agents"],
  set_sidebar_script: ["sidebar", "sidebar", "script"],
  undo_sidebar_script: ["sidebar", "sidebar", "undo"],
  reset_sidebar_script: ["sidebar", "sidebar", "script", "reset"],
  add_remote: ["remotes", "remotes"],
  set_level: ["levels", "effort-levels", "levels"],
  set_permissions: ["permissions", "permissions", "sets"],
  remove_permissions: ["permissions", "permissions", "sets", "reset"],
  set_default_permissions: ["permissions", "permissions", "default"],
  add_environment: ["environments", "environments"],
  remove_environment: ["environments", "environments"],
} as const;
type Action = keyof typeof actions;
export const actionNames = Object.keys(actions) as Action[];
export const SETTINGS_GROUPS = Object.groupBy(
  actionNames,
  (action) => actions[action][0],
) as Record<(typeof actions)[Action][0], Action[]>;
