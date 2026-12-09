import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { LaunchUpdateGate } from "./LaunchUpdateGate";
import { RendererErrorBoundary, installGlobalRendererErrorTelemetry } from "./RendererErrorBoundary";
import "./styles.css";
import "./beat";

installGlobalRendererErrorTelemetry();

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <RendererErrorBoundary>
      <LaunchUpdateGate>
        <App />
      </LaunchUpdateGate>
    </RendererErrorBoundary>
  </React.StrictMode>
);
