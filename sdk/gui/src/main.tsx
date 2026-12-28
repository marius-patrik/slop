import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import "./styles.css";

const root = document.getElementById("root");
if (!root) throw new Error("main: #root missing");
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Hot reload: instance state/settings persist to localStorage on every
// dispatch, so accepting HMR (full reload) loses nothing. Definition-
// level hot swap without reload: Registry.replace (sdk/src/v2/surfaces).
if (import.meta.hot) import.meta.hot.accept(() => location.reload());
