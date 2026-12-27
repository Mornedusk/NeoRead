import { api } from "@neoread/api";

export async function chooseDirectory() {
  const desktop = window.neoreadDesktop;
  if (desktop?.chooseChatWorkDirectory) return desktop.chooseChatWorkDirectory();
  return (await api.chooseChatWorkDirectory()).directory;
}
