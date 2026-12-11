import { useState, useRef, useEffect } from 'react'
import {
  ChevronDown, ChevronRight, Image,
  Pencil, Check, X, PersonStanding, Users, PanelLeftClose, PanelLeftOpen, Lightbulb, Sparkles, Link2,
} from 'lucide-react'
import useAssetStore from '../../store/useAssetStore'
import useBatchStore from '../../store/useBatchStore'
import { usePanelStore, usePanelStoreApi } from '../../store/PanelStoreContext'
import { usePanelSidebarStore } from '../../store/SidebarStoreContext'
import useSessionStore from '../../store/useSessionStore'
import EditCategoryModal from './EditCategoryModal'

const TYPE_ICON = {
  background: <Image          size={13} />,
  character:  <Users          size={13} />,
  animation:  <PersonStanding size={13} />,
  inspiration: <Lightbulb       size={13} />,
}
const TYPE_LABEL = {
  background: 'Background',
  character:  'Character',
  animation:  'Movement',
  inspiration: 'Inspiration',
}

// ─── CATEGORY ITEM ────────────────────────────────────────────
function CategoryItem({ category, styleId, type, styleTypeId, isUncategorized }) {
  const selectedCategory = usePanelStore((s) => s.selectedCategory)
  const selectCategory   = usePanelStore((s) => s.selectCategory)
  const isSelected = selectedCategory?.id === category.id
  const assetCount = category.asset_count ?? 0
  const isEmpty    = assetCount === 0

  return (
    <button
      onClick={() => selectCategory({ ...category, type, styleId, style_type_id: styleTypeId })}
      className={`
        w-full text-left pl-8 pr-2 py-1 rounded-md
        flex items-center justify-between gap-2
        transition-all duration-150 group/cat
        ${isSelected
          ? isUncategorized
            ? 'bg-amber-500/20 text-amber-400'
            : 'bg-c-accent text-c-on-accent'
          : isUncategorized
            ? 'text-amber-500/60 hover:bg-amber-500/10 hover:text-amber-400'
            : isEmpty
              ? 'text-c-text-4 hover:text-c-text-3 hover:bg-c-raised/40'
              : 'text-c-text-2 hover:text-c-text hover:bg-c-hover'
        }
      `}
    >
      <span className={`text-[11px] truncate font-normal ${isSelected ? 'font-medium' : ''}`}>
        {category.name}
      </span>

      {/* Index Flow: this row exists only because another style lends it. */}
      {category.borrowed && (
        <Link2
          size={10}
          className={`flex-shrink-0 ${isSelected ? 'opacity-70' : 'text-c-text-4'}`}
          aria-label="Linked from another style"
        />
      )}
    </button>
  )
}

// ─── TYPE SECTION ─────────────────────────────────────────────
function TypeSection({ typeData, styleId }) {
  const toggleOpenType = useSessionStore(s => s.toggleOpenType)
  const startTypeBatch = useBatchStore(s => s.startTypeBatch)
  // Expanded state is remembered per asset TYPE (not per style), so opening
  // Background in one style keeps it open after switching styles — and it is
  // persisted, so it also restores on launch.
  const open = useSessionStore(s => s.openTypes.includes(typeData.type))
  const [editCatOpen, setEditCatOpen] = useState(false)
  const [menuPos, setMenuPos]         = useState(null)   // { x, y } | null
  const [loadingBatch, setLoadingBatch] = useState(false)

  // Total taggable assets across all real categories of this type.
  const typeAssetCount = typeData.categories
    .filter(c => c.name !== '⚠ Uncategorized')
    .reduce((sum, c) => sum + (c.asset_count || 0), 0)

  const handleToggle = () => toggleOpenType(typeData.type, !open)

  const handleContextMenu = (e) => {
    e.preventDefault()
    e.stopPropagation()
    setMenuPos({ x: e.clientX, y: e.clientY })
  }

  const handleBatchTagType = async () => {
    setMenuPos(null)
    if (typeAssetCount === 0 || loadingBatch) return
    setLoadingBatch(true)
    try {
      const res = await window.api.getAssetsByStyleType(typeData.id)
      if (res?.success && res.data?.length) {
        startTypeBatch(res.data, typeData.type)
      }
    } finally {
      setLoadingBatch(false)
    }
  }

  return (
    <div className="mb-1">
      <div className="flex items-center group/type" onContextMenu={handleContextMenu}>
        {/* Expand toggle + label */}
        <button
          onClick={handleToggle}
          className="flex-1 flex items-center gap-1.5 pl-2 pr-1 py-1.5
            text-[11px] font-semibold text-c-text uppercase tracking-wider
            hover:text-c-text transition-colors min-w-0"
        >
          <span className="text-c-text flex-shrink-0">
            {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
          </span>
          <span className="text-c-text flex-shrink-0">{TYPE_ICON[typeData.type]}</span>
          <span className="flex-1 text-left truncate">{TYPE_LABEL[typeData.type] || typeData.type}</span>
        </button>

        {/* Edit categories button — muncul saat hover */}
        <button
          onClick={(e) => { e.stopPropagation(); setEditCatOpen(true) }}
          className="flex-shrink-0 p-1 mr-1 rounded
            opacity-0 group-hover/type:opacity-100
            text-c-text-4 hover:text-c-accent hover:bg-c-raised
            transition-all duration-150"
          title="Edit categories"
        >
          <Pencil size={13} />
        </button>
      </div>

      {open && (
        <div className="ml-1 space-y-0.5 mb-1">
          {typeData.categories
            .filter(cat => cat.name !== '⚠ Uncategorized')
            .map(cat => (
              <CategoryItem key={cat.id} category={cat} styleId={styleId} type={typeData.type} styleTypeId={typeData.id} />
            ))
          }

          {/* Uncategorized — paling bawah, hanya tampil jika ada */}
          {typeData.categories.filter(cat => cat.name === '⚠ Uncategorized').map(cat => (
            <div key={cat.id} className="mt-1 pt-1 border-t border-c-border">
              <CategoryItem
                category={cat}
                styleId={styleId}
                type={typeData.type}
                styleTypeId={typeData.id}
                isUncategorized
              />
            </div>
          ))}
        </div>
      )}

      {/* Edit Category Modal */}
      {editCatOpen && (
        <EditCategoryModal
          typeData={typeData}
          styleId={styleId}
          onClose={() => setEditCatOpen(false)}
        />
      )}

      {/* Right-click context menu — batch tag the whole type */}
      {menuPos && (
        <>
          <div
            className="fixed inset-0 z-40"
            onClick={() => setMenuPos(null)}
            onContextMenu={(e) => { e.preventDefault(); setMenuPos(null) }}
          />
          <div
            className="fixed z-50 min-w-[200px] bg-c-surface border border-c-border rounded-lg shadow-2xl py-1"
            style={{ top: menuPos.y, left: menuPos.x }}
          >
            <button
              onClick={handleBatchTagType}
              disabled={typeAssetCount === 0 || loadingBatch}
              className={`w-full flex items-center gap-2 px-3 py-2 text-xs text-left transition-colors
                ${typeAssetCount === 0
                  ? 'text-c-text-4 cursor-not-allowed'
                  : 'text-c-text-2 hover:bg-c-hover hover:text-c-text'
                }`}
            >
              <Sparkles size={13} className="text-c-accent flex-shrink-0" />
              {loadingBatch
                ? 'Loading…'
                : `Batch Tag all ${TYPE_LABEL[typeData.type] || typeData.type} (${typeAssetCount})`}
            </button>
          </div>
        </>
      )}
    </div>
  )
}

// ─── STYLE DROPDOWN ───────────────────────────────────────────
// Picks the active style. The trigger shows the current style (name +
// description); the menu lists every style, each with an inline rename.
// Keyboard: ↑/↓ move, Enter picks, Esc closes. A filter box appears once the
// list is long enough to be worth searching.
const FILTER_THRESHOLD = 6

function StyleRow({ style, isSelected, isActive, onPick, onRename, onHover }) {
  const [editing, setEditing] = useState(false)
  const [nameVal, setNameVal] = useState(style.name)
  const [descVal, setDescVal] = useState(style.description || '')
  const nameRef               = useRef(null)
  const rowRef                = useRef(null)

  useEffect(() => {
    if (editing && nameRef.current) {
      nameRef.current.focus()
      nameRef.current.select()
    }
  }, [editing])

  // Keep the keyboard-highlighted row in view while arrowing through a long list.
  useEffect(() => {
    if (isActive) rowRef.current?.scrollIntoView({ block: 'nearest' })
  }, [isActive])

  const startEdit = (e) => {
    e.stopPropagation()
    setNameVal(style.name)
    setDescVal(style.description || '')
    setEditing(true)
  }

  const confirmEdit = async (e) => {
    e?.stopPropagation()
    const nameTrimmed = nameVal.trim()
    // Always send, even if unchanged, so the description is saved too.
    if (nameTrimmed) await onRename(style.id, nameTrimmed, descVal.trim())
    setEditing(false)
  }

  const cancelEdit = (e) => {
    e?.stopPropagation()
    setEditing(false)
  }

  // Stop propagation so the menu's own arrow/Enter/Esc handling doesn't fire
  // while typing a name.
  const handleEditKey = (e) => {
    e.stopPropagation()
    if (e.key === 'Enter' && !e.shiftKey) confirmEdit()
    if (e.key === 'Escape') cancelEdit()
  }

  if (editing) {
    return (
      <div
        ref={rowRef}
        className="flex flex-col gap-1.5 px-2.5 py-2 mx-1 rounded-md border border-c-accent bg-c-raised"
        onClick={(e) => e.stopPropagation()}
      >
        <input
          ref={nameRef}
          value={nameVal}
          onChange={(e) => setNameVal(e.target.value)}
          onKeyDown={handleEditKey}
          placeholder="Style name"
          className="w-full bg-transparent text-c-text text-xs font-semibold outline-none
            border-b border-c-accent/60 pb-0.5"
        />
        <input
          value={descVal}
          onChange={(e) => setDescVal(e.target.value)}
          onKeyDown={handleEditKey}
          placeholder="Description"
          className="w-full bg-transparent text-c-text-3 text-[10px] outline-none
            border-b border-c-border-2 pb-0.5"
        />
        <div className="flex gap-3 pt-0.5">
          <button onClick={confirmEdit}
            className="flex items-center gap-1 text-[10px] text-c-accent hover:text-c-accent-h">
            <Check size={11} /> Save
          </button>
          <button onClick={cancelEdit}
            className="flex items-center gap-1 text-[10px] text-c-text-4 hover:text-c-text-2">
            <X size={11} /> Cancel
          </button>
        </div>
      </div>
    )
  }

  return (
    <div
      ref={rowRef}
      role="option"
      aria-selected={isSelected}
      onClick={() => onPick(style.id)}
      onMouseEnter={onHover}
      className={`group/row relative flex items-center gap-2 px-2.5 py-1.5 mx-1 rounded-md cursor-pointer
        transition-colors duration-100
        ${isActive ? 'bg-c-hover' : ''}
        ${isSelected ? 'text-c-text' : 'text-c-text-2'}`}
    >
      {/* Selection marker — fixed width so names stay aligned */}
      <span className="w-3 flex-shrink-0 flex justify-center">
        {isSelected && <Check size={12} className="text-c-accent" />}
      </span>

      <div className="flex-1 min-w-0">
        <p className={`text-[12px] leading-tight truncate ${isSelected ? 'font-bold' : 'font-medium'}`}>
          {style.name}
        </p>
        <p className="text-[10px] leading-tight truncate text-c-text-3 mt-0.5">
          {style.description || '—'}
        </p>
      </div>

      <button
        onClick={startEdit}
        className="flex-shrink-0 p-1 rounded opacity-0 group-hover/row:opacity-100
          text-c-text-4 hover:text-c-text-2 hover:bg-c-raised transition-opacity"
        title="Edit name and description"
      >
        <Pencil size={10} />
      </button>
    </div>
  )
}

function StyleDropdown({ tree, selectedStyleId, onSelectStyle }) {
  const { renameStyle }       = useAssetStore()
  const [open, setOpen]       = useState(false)
  const [filter, setFilter]   = useState('')
  const [active, setActive]   = useState(-1)   // keyboard-highlighted row index
  const rootRef               = useRef(null)
  const filterRef             = useRef(null)
  const triggerRef            = useRef(null)

  const selected  = tree.find((s) => s.id === selectedStyleId) || null
  const showFilter = tree.length > FILTER_THRESHOLD
  const q          = filter.trim().toLowerCase()
  const visible    = q
    ? tree.filter((s) => `${s.name} ${s.description || ''}`.toLowerCase().includes(q))
    : tree

  // Close on outside click.
  useEffect(() => {
    if (!open) return
    const handler = (e) => { if (!rootRef.current?.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [open])

  // Focus the filter box (or the list) on open so the keyboard works at once.
  useEffect(() => {
    if (!open) return
    const t = setTimeout(() => (filterRef.current ?? rootRef.current?.querySelector('[role=listbox]'))?.focus(), 0)
    return () => clearTimeout(t)
  }, [open])

  // Opening resets the filter and starts the highlight on the current style.
  const openMenu = () => {
    setFilter('')
    setActive(Math.max(0, tree.findIndex((s) => s.id === selectedStyleId)))
    setOpen(true)
  }
  const toggleMenu = () => (open ? setOpen(false) : openMenu())

  const pick = (id) => {
    onSelectStyle(id)
    setOpen(false)
    triggerRef.current?.focus()
  }

  const handleMenuKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); setOpen(false); triggerRef.current?.focus(); return }
    if (!visible.length) return
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((i) => (i + 1) % visible.length) }
    if (e.key === 'ArrowUp')   { e.preventDefault(); setActive((i) => (i - 1 + visible.length) % visible.length) }
    if (e.key === 'Enter')     { e.preventDefault(); const s = visible[active]; if (s) pick(s.id) }
  }

  const handleTriggerKey = (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); openMenu() }
  }

  return (
    <div ref={rootRef} className="relative px-2 py-2 border-b border-c-border flex-shrink-0">
      {/* Trigger — the current style */}
      <button
        ref={triggerRef}
        onClick={toggleMenu}
        onKeyDown={handleTriggerKey}
        aria-haspopup="listbox"
        aria-expanded={open}
        className={`w-full flex items-center gap-2 px-3 py-2 rounded-lg border text-left
          bg-c-accent text-c-on-accent border-c-accent
          transition-all duration-150 outline-none
          focus-visible:ring-2 focus-visible:ring-c-accent/50 focus-visible:ring-offset-1 focus-visible:ring-offset-c-surface
          ${open ? 'shadow-lg shadow-c-accent/30' : 'hover:bg-c-accent-h hover:border-c-accent-h'}`}
      >
        <div className="flex-1 min-w-0">
          <p className="text-[12px] font-bold leading-tight truncate">
            {selected?.name ?? 'Select a style'}
          </p>
          <p className="text-[10px] leading-tight text-c-on-accent/70 truncate mt-0.5">
            {selected ? (selected.description || '—') : `${tree.length} styles`}
          </p>
        </div>
        <ChevronDown
          size={14}
          className={`flex-shrink-0 text-c-on-accent/70 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {/* Menu */}
      {open && (
        <div
          className="absolute left-2 right-2 top-full -mt-1 z-30
            bg-c-surface border border-c-border-2 rounded-lg shadow-2xl overflow-hidden"
          onKeyDown={handleMenuKey}
        >
          {showFilter && (
            <div className="p-1.5 border-b border-c-border">
              <input
                ref={filterRef}
                value={filter}
                onChange={(e) => { setFilter(e.target.value); setActive(0) }}
                placeholder={`Filter ${tree.length} styles…`}
                className="w-full px-2 py-1 rounded-md text-[11px] bg-c-raised text-c-text
                  placeholder-c-text-4 border border-c-border focus:border-c-accent outline-none"
              />
            </div>
          )}

          <div role="listbox" tabIndex={-1} className="max-h-72 overflow-y-auto py-1 outline-none">
            {visible.map((style, i) => (
              <StyleRow
                key={style.id}
                style={style}
                isSelected={style.id === selectedStyleId}
                isActive={i === active}
                onHover={() => setActive(i)}
                onPick={pick}
                onRename={renameStyle}
              />
            ))}
            {!visible.length && (
              <p className="px-3 py-2 text-[11px] text-c-text-4">No styles match “{filter}”.</p>
            )}
          </div>
        </div>
      )}
    </div>
  )
}

// ─── SIDEBAR ──────────────────────────────────────────────────
export default function Sidebar() {
  // Workspace-level state (tree/pack/scan) is shared → read from the main store.
  const { tree, treeLoading, scanning } = useAssetStore()
  // Panel-level state (style/category/search) → read from this panel's store.
  const selectedStyleId = usePanelStore((s) => s.selectedStyleId)
  const selectStyle     = usePanelStore((s) => s.selectStyle)
  const clearSearch     = usePanelStore((s) => s.clearSearch)
  const panelApi        = usePanelStoreApi()
  const { isOpen, width, toggleSidebar, setSidebarWidth } = usePanelSidebarStore()

  useEffect(() => {
    if (tree.length > 0 && selectedStyleId === null) {
      selectStyle(tree[0].id)
    }
  }, [tree])

  // Reset grid saat ganti style
  const handleSelectStyle = (styleId) => {
    if (styleId === selectedStyleId) return
    selectStyle(styleId)
    panelApi.getState().selectCategory(null)
    clearSearch()
  }

  const selectedStyle = tree.find(s => s.id === selectedStyleId) || null

  const sidebarRef = useRef(null)
  const isResizing = useRef(false)
  // true while dragging the resize handle → temporarily disables the width
  // transition so the sidebar tracks the cursor instantly instead of lagging.
  const [dragging, setDragging] = useState(false)

  useEffect(() => {
    const handleMouseMove = (e) => {
      if (!isResizing.current || !sidebarRef.current) return
      const rect     = sidebarRef.current.parentElement.getBoundingClientRect()
      const newWidth = e.clientX - rect.left
      if (newWidth > 150 && newWidth < 500) setSidebarWidth(newWidth)
    }
    const handleMouseUp = () => {
      if (isResizing.current) { isResizing.current = false; setDragging(false) }
    }
    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)
    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
    }
  }, [setSidebarWidth])

  const startResize = (e) => {
    if (e.button !== 0) return
    isResizing.current = true
    setDragging(true)
    e.preventDefault()
  }

  // Single container whose WIDTH animates between collapsed (56px) and the
  // user's width, so hiding/showing the sidebar slides instead of snapping.
  const COLLAPSED_W = 56

  return (
    <div
      ref={sidebarRef}
      className={`h-full bg-c-surface border-r border-c-border flex flex-col overflow-hidden flex-shrink-0 relative
        ${dragging ? '' : 'transition-[width] duration-300 ease-in-out'}`}
      style={{ width: `${isOpen ? width : COLLAPSED_W}px` }}
    >
      {!isOpen ? (
        /* Collapsed — just the reopen button */
        <div className="flex flex-col items-center pt-3">
          <button
            onClick={toggleSidebar}
            className="p-2 rounded-lg bg-c-raised hover:bg-c-hover text-c-text-3 hover:text-c-text transition-all"
            title="Show sidebar"
          >
            <PanelLeftOpen size={18} />
          </button>
        </div>
      ) : (
        /* Expanded — fixed inner width so content doesn't reflow mid-animation */
        <div className="h-full flex flex-col" style={{ width: `${width}px` }}>
          {/* Header */}
          <div className="px-3 py-2.5 border-b border-c-border flex items-center justify-between flex-shrink-0">
            <p className="text-[10px] text-c-text-4 uppercase tracking-widest font-medium">
              Assets Library
            </p>
            <button
              onClick={toggleSidebar}
              className="p-1 rounded hover:bg-c-hover text-c-text-3 hover:text-c-text transition-all"
              title="Hide sidebar"
            >
              <PanelLeftClose size={16} />
            </button>
          </div>

          {/* Style picker */}
          {!treeLoading && !scanning && tree.length > 0 && (
            <StyleDropdown
              tree={tree}
              selectedStyleId={selectedStyleId}
              onSelectStyle={handleSelectStyle}
            />
          )}

          {/* Loading */}
          {(treeLoading || scanning) && (
            <div className="flex items-center gap-2 px-3 py-4 text-c-text-3 text-xs">
              <div className="w-3 h-3 border border-c-border-2 border-t-c-accent rounded-full animate-spin" />
              {scanning ? 'Scanning folder...' : 'Memuat aset...'}
            </div>
          )}

          {/* Empty */}
          {!treeLoading && !scanning && tree.length === 0 && (
            <div className="px-3 py-4 text-c-text-4 text-xs text-center">
              <p>No assets found.</p>
              <p className="mt-1">Click Rescan in the toolbar.</p>
            </div>
          )}

          {/* Category tree — mr-1 clears the resize handle so the scrollbar doesn't collide */}
          <div className="flex-1 overflow-y-auto px-2 py-2 mr-1">
            {selectedStyle && selectedStyle.types.map(typeData => (
              <TypeSection key={typeData.id} typeData={typeData} styleId={selectedStyle.id} />
            ))}
          </div>
        </div>
      )}

      {/* Resize handle — only when expanded */}
      {isOpen && (
        <div
          onMouseDown={startResize}
          className="absolute right-0 top-0 w-1 h-full cursor-col-resize hover:bg-c-accent/50 transition-colors z-10"
        />
      )}
    </div>
  )
}