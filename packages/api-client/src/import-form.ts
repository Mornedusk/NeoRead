/** Both the native picker and browser drops use the library view key. */
export function importForm(file: File, target = "") {
  const form = new FormData();
  if (target.startsWith("smart:"))
    form.append("smartCategory", target.slice(6));
  else if (target) form.append("folder", target.replace(/^folder:/, ""));
  form.append("file", file);
  return form;
}
