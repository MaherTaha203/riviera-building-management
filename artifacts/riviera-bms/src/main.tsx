import { createRoot } from "react-dom/client";
import { setAuthTokenGetter, setBaseUrl, setUnauthorizedHandler } from "@workspace/api-client-react";
import { getToken, clearToken } from "./lib/auth";
import { resolveApiBaseUrl, renderConfigError, ApiConfigError } from "./lib/config";
import App from "./App";
import "./index.css";

function bootstrap(): void {
  let apiBaseUrl: string;
  try {
    apiBaseUrl = resolveApiBaseUrl();
  } catch (error) {
    if (error instanceof ApiConfigError) {
      // Fail loudly and visibly instead of silently calling the wrong origin.
      renderConfigError(error.message);
      return;
    }
    throw error;
  }

  setBaseUrl(apiBaseUrl);
  setAuthTokenGetter(getToken);
  setUnauthorizedHandler((requestToken) => {
    // A response from a previous session must never clear a newly signed-in one.
    if (getToken() !== requestToken) return;
    clearToken();
    // A full navigation also drops all in-memory financial query/cache state.
    const base = import.meta.env.BASE_URL.replace(/\/$/, "");
    window.location.replace(base + "/login?session=expired");
  });

  createRoot(document.getElementById("root")!).render(<App />);
}

bootstrap();
