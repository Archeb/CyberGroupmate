<script>
  import { onMount } from 'svelte';
  import { get } from 'svelte/store';
  import { connectWS } from './lib/ws.js';
  import { api } from './lib/api.js';
  import { appState, activeTab, wsStatus } from './lib/stores.js';
  import Navbar from './components/Navbar.svelte';
  import StatsBar from './components/StatsBar.svelte';
  import TabNav from './components/TabNav.svelte';
  import MessagesPanel from './panels/MessagesPanel.svelte';
  import TopicsPanel from './panels/TopicsPanel.svelte';
  import QueuePanel from './panels/QueuePanel.svelte';
  import DecisionsPanel from './panels/DecisionsPanel.svelte';
  import CodeActPanel from './panels/CodeActPanel.svelte';
  import SubagentTasksPanel from './panels/SubagentTasksPanel.svelte';
  import McpPanel from './panels/McpPanel.svelte';
  import RecordingPanel from './panels/RecordingPanel.svelte';
  import LLMLogPanel from './panels/LLMLogPanel.svelte';
  import TokenStatsPanel from './panels/TokenStatsPanel.svelte';
  import MemoryPanel from './panels/MemoryPanel.svelte';
  import StickersPanel from './panels/StickersPanel.svelte';
  import SkillsPanel from './panels/SkillsPanel.svelte';
  import SchedulerPanel from './panels/SchedulerPanel.svelte';
  import SystemPanel from './panels/SystemPanel.svelte';
  import ConfigPanel from './panels/ConfigPanel.svelte';
  import BackgroundAgentPanel from './panels/BackgroundAgentPanel.svelte';
  import TopicDetailPanel from './panels/TopicDetailPanel.svelte';
  import EnqueueModal from './panels/EnqueueModal.svelte';
  import MemoryEditModal from './panels/MemoryEditModal.svelte';

  const OVERVIEW_POLL_WS_CONNECTED_MS = 30000;
  const OVERVIEW_POLL_WS_DISCONNECTED_MS = 5000;

  let refreshTimer;

  async function refreshOverview() {
    if (document.hidden) return;
    try {
      const snapshot = await api('/overview');
      appState.set(snapshot);
    } catch { /* ignore */ }
  }

  function schedulePeriodicRefresh() {
    if (refreshTimer) clearTimeout(refreshTimer);
    const delay = get(wsStatus) === 'connected'
      ? OVERVIEW_POLL_WS_CONNECTED_MS
      : OVERVIEW_POLL_WS_DISCONNECTED_MS;
    refreshTimer = setTimeout(async () => {
      await refreshOverview();
      schedulePeriodicRefresh();
    }, delay);
  }

  onMount(() => {
    // Auto theme
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    function applyTheme(e) { document.documentElement.setAttribute('data-theme', e.matches ? 'dark' : 'light'); }
    applyTheme(mq);
    mq.addEventListener('change', applyTheme);

    const onVisibilityChange = () => {
      if (!document.hidden) {
        refreshOverview();
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    connectWS();
    const unsubWs = wsStatus.subscribe(() => {
      schedulePeriodicRefresh();
    });

    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      unsubWs();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      mq.removeEventListener('change', applyTheme);
    };
  });
</script>

<div class="bg-base-300 min-h-screen">
  <Navbar />

  <div class="container mx-auto p-4">
    <StatsBar />
    <TabNav />

    {#if $activeTab === 'messages'}<MessagesPanel />
    {:else if $activeTab === 'topics'}<TopicsPanel />
    {:else if $activeTab === 'queue'}<QueuePanel />
    {:else if $activeTab === 'decisions'}<DecisionsPanel />
    {:else if $activeTab === 'codeact'}<CodeActPanel />
    {:else if $activeTab === 'subagent-tasks'}<SubagentTasksPanel />
    {:else if $activeTab === 'mcp'}<McpPanel />
    {:else if $activeTab === 'recording'}<RecordingPanel />
    {:else if $activeTab === 'llm-log'}<LLMLogPanel />
    {:else if $activeTab === 'token-stats'}<TokenStatsPanel />
    {:else if $activeTab === 'memory'}<MemoryPanel />
    {:else if $activeTab === 'stickers'}<StickersPanel />
    {:else if $activeTab === 'skills'}<SkillsPanel />
    {:else if $activeTab === 'scheduler'}<SchedulerPanel />
    {:else if $activeTab === 'system'}<SystemPanel />
    {:else if $activeTab === 'background-agent'}<BackgroundAgentPanel />
    {:else if $activeTab === 'config'}<ConfigPanel />
    {:else if $activeTab === 'topic-detail'}<TopicDetailPanel />
    {/if}

    <EnqueueModal />
    <MemoryEditModal />
  </div>
</div>
