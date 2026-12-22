import "@fontsource/jetbrains-mono/latin-400.css";
import "@fontsource/jetbrains-mono/latin-500.css";
import "@fontsource/jetbrains-mono/latin-700.css";
import "@fontsource/jetbrains-mono/latin-800.css";
import "./styles.css";

import { mount } from "svelte";
import App from "./App.svelte";
import { dashboardQueryError } from "./routing.js";

const target = document.getElementById("app");

if (!target) {
  throw new Error("Missing #app");
}

const queryError = dashboardQueryError(new URLSearchParams(location.search));
if (queryError) {
  target.setAttribute("role", "alert");
  target.classList.add("shell");
  target.textContent = queryError;
} else {
  mount(App, { target });
}
