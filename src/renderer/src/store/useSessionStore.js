import { create } from 'zustand'
import { persist } from 'zustand/middleware'

// Remembers the last MAIN-panel view so the app reopens where you left off:
// which pack + style + category, and which sidebar type sections were expanded.
// Kept separate from useAssetStore so we only persist this small snapshot,
// never the transient tree/assets/loading state.
const useSessionStore = create(
  persist(
    (set) => ({
      packIndex:   0,
      styleId:     null,
      category:    null,      // full category object (needs .id to re-select)
      // Expanded TypeSections in the sidebar, keyed by asset TYPE
      // ('background' | 'character' | 'animation' | 'inspiration'), not by
      // style_type id — so a section opened in one style stays open when you
      // switch to another style, and survives a rescan (which renumbers ids).
      openTypes:   [],

      setView: ({ packIndex, styleId, category }) =>
        set({ packIndex, styleId, category }),

      toggleOpenType: (type, isOpen) =>
        set((state) => ({
          openTypes: isOpen
            ? Array.from(new Set([...state.openTypes, type]))
            : state.openTypes.filter((x) => x !== type),
        })),
    }),
    {
      name: 'session-view',
      // v1: openTypeIds (per-style numeric ids) → openTypes (type keys). The
      // old ids can't be mapped to a type here, so start with all collapsed.
      version: 1,
      migrate: (persisted) => {
        const next = { ...(persisted || {}), openTypes: [] }
        delete next.openTypeIds
        return next
      },
    }
  )
)

export default useSessionStore
