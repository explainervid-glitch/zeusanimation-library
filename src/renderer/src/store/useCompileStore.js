import { create } from 'zustand'
import { persist } from 'zustand/middleware'

// "Compile" (3D pack only): pick one Character + one Movement asset, then run
// Import-character → Append-movement into Blender's Temporary scene in one go.
// Only isCompileMode is persisted (sticky toggle across sessions); the picked
// character/movement slots stay session-only.
const useCompileStore = create(
  persist(
    (set) => ({
      isCompileMode: false,
      character: null,   // asset row, type 'character'
      movement:  null,   // asset row, type 'animation' (movement)

      enterCompileMode:  () => set({ isCompileMode: true }),
      exitCompileMode:   () => set({ isCompileMode: false, character: null, movement: null }),
      toggleCompileMode: () => set((s) =>
        s.isCompileMode
          ? { isCompileMode: false, character: null, movement: null }
          : { isCompileMode: true }
      ),

      // Route a clicked asset into its slot by category type. Clicking another
      // asset of the same type replaces the slot. Other types are ignored.
      pickAsset: (asset, type) => {
        if (type === 'character')      set({ character: asset })
        else if (type === 'animation') set({ movement: asset })
      },

      clearCharacter: () => set({ character: null }),
      clearMovement:  () => set({ movement: null }),
    }),
    {
      name: 'compile-store',                         // localStorage key
      partialize: (s) => ({ isCompileMode: s.isCompileMode }),  // persist toggle only
    }
  )
)

export default useCompileStore
