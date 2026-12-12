import { create } from 'zustand'
import { persist, createJSONStorage } from 'zustand/middleware'
import { createSafeStorage } from '../lib/safe-storage'

export type Tab = 'chat' | 'image' | 'audio' | 'music' | 'video' | 'embeddings' | 'workflows' | 'playground'

interface SettingsState {
  activeTab: Tab
  setActiveTab: (tab: Tab) => void
  sidebarOpen: boolean
  setSidebarOpen: (open: boolean) => void
  toggleSidebar: () => void
  selectedModels: Record<string, string>
  setSelectedModel: (tab: string, modelId: string) => void
  playgroundAgentModel: string
  setPlaygroundAgentModel: (modelId: string) => void
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      activeTab: 'chat',
      setActiveTab: (tab) => set({ activeTab: tab }),
      sidebarOpen: true,
      setSidebarOpen: (open) => set({ sidebarOpen: open }),
      toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
      selectedModels: {},
      setSelectedModel: (tab, modelId) =>
        set((s) => ({ selectedModels: { ...s.selectedModels, [tab]: modelId } })),
      playgroundAgentModel: '',
      setPlaygroundAgentModel: (modelId) => set({ playgroundAgentModel: modelId }),
    }),
    {
      name: 'venice-settings',
      version: 2,
      migrate: (persisted, version) => {
        if (!persisted || typeof persisted !== 'object') return persisted as SettingsState
        const s = persisted as Partial<SettingsState>
        if (version < 2) {
          // The RunPod chat brain moved from Qwen3-VL-8B to Qwen3-VL-32B;
          // rewrite a stored 8B picker value so it keeps pointing at RunPod.
          const oldValue = 'runpod:qwen3-vl-8b-uncensored'
          const newValue = 'runpod:qwen3-vl-32b-uncensored'
          if (s.selectedModels) {
            for (const tab of Object.keys(s.selectedModels)) {
              if (s.selectedModels[tab] === oldValue) s.selectedModels[tab] = newValue
            }
          }
          if (s.playgroundAgentModel === oldValue) s.playgroundAgentModel = newValue
        }
        return s as SettingsState
      },
      storage: createJSONStorage(() => createSafeStorage()),
    },
  ),
)
