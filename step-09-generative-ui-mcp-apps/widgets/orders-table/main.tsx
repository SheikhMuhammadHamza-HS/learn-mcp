import { useState } from "react";
import { createRoot } from "react-dom/client";
import { useWidget } from "@shared/connect";

// Placeholder for prompt 4: it only proves the build and the host connection
// work. The real orders table replaces this body in prompt 4.
function OrdersTable() {
  const [received, setReceived] = useState(false);
  const { isConnected, error } = useWidget("OrdersTable", (app) => {
    app.ontoolresult = () => setReceived(true);
  });

  if (error) return <p role="alert">Could not connect to the chat: {error.message}</p>;
  if (!isConnected) return <p>Connecting…</p>;
  return <p>{received ? "Orders received." : "Waiting for orders…"}</p>;
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
