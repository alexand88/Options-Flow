import { useEffect } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "@/lib/queryClient";
import { Toaster } from "@/components/ui/toaster";
import { OptionsApp } from "@/pages/OptionsApp";

// Apply dark mode on initial load before React hydrates
// (This runs in the browser before React renders)
if (typeof document !== "undefined") {
  document.documentElement.classList.add("dark");
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <OptionsApp />
      <Toaster />
    </QueryClientProvider>
  );
}
