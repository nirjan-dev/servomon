<script setup lang="ts">
import type { NavigationMenuItem } from "@nuxt/ui";

// Logs shell: one sidebar destination; each view is a child route
// (pages/logs/<view>.vue) listed here.
const views: NavigationMenuItem[] = [
  { label: "Browse", icon: "i-lucide-text-search", to: "/logs/browse" },
  { label: "Sources", icon: "i-lucide-list-tree", to: "/logs/sources" },
  { label: "Needs attention", icon: "i-lucide-circle-alert", to: "/logs/attention" },
];
</script>

<template>
  <UDashboardPanel id="logs">
    <template #header>
      <UDashboardNavbar title="Logs">
        <template #leading>
          <UDashboardSidebarCollapse />
        </template>
      </UDashboardNavbar>
      <UDashboardToolbar>
        <UNavigationMenu :items="views" highlight class="-mx-1 flex-1" aria-label="Logs views" />
      </UDashboardToolbar>
    </template>

    <template #body>
      <NuxtPage />
    </template>
  </UDashboardPanel>
</template>
