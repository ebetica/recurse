// A modal two-button question whose safe answer is the focused default;
// centred because pane closes and phone Back have no anchor for a popover.

/** Resolves true only when the person picks `confirm`; Escape keeps `keep`. */
export function askToConfirm(options: {
  title: string;
  keep: string;
  confirm: string;
  danger?: boolean;
  /** Shown under the title, such as a warning or a checkbox. */
  detail?: Node;
}): Promise<boolean> {
  const returnFocus =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  const dialog = document.createElement("dialog");
  dialog.className = "settings-sheet confirm-dialog";
  dialog.setAttribute("aria-labelledby", "confirm-dialog-title");
  const form = document.createElement("form");
  form.method = "dialog";
  form.innerHTML = `<h2 id="confirm-dialog-title"></h2><div id="confirm-dialog-detail"></div>
    <div class="dialog-buttons">
      <button class="btn" value="keep" autofocus></button>
      <button class="btn danger" value="confirm"></button>
    </div>`;
  form.querySelector("h2")!.textContent = options.title;
  if (options.detail) {
    form.querySelector("div")!.append(options.detail);
    dialog.setAttribute("aria-describedby", "confirm-dialog-detail");
  }
  const [keep, confirm] = form.querySelectorAll("button");
  keep!.textContent = options.keep;
  confirm!.textContent = options.confirm;
  if (options.danger === false) confirm!.classList.remove("danger");
  // Invariant: Enter never confirms the destructive answer.
  confirm!.addEventListener("keydown", (event) => {
    if (event.key === "Enter") event.preventDefault();
  });
  dialog.append(form);
  return new Promise((resolve) => {
    dialog.addEventListener(
      "close",
      () => {
        dialog.remove();
        if (returnFocus?.isConnected)
          returnFocus.focus({ preventScroll: true });
        resolve(dialog.returnValue === "confirm");
      },
      { once: true },
    );
    document.body.append(dialog);
    dialog.showModal();
    keep!.focus();
  });
}
