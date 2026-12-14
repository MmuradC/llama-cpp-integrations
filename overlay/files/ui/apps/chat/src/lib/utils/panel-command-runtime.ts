/**
 * panel-command-runtime: the in-tree shim that lets out-of-tree panel files (panel/frontend/**) import icons and the toast helper. Those files are outside ui/apps/chat, so a bare `@lucide/svelte` or `svelte-sonner` specifier resolves node_modules from their own path and never finds ui/apps/chat/node_modules (RightBar.svelte documents the same). Everything they need comes through here.
 * The symbol list is the union of what the panel files import. Add names there first, then here, with no extra symbols.
 */

export { default as Activity } from '@lucide/svelte/icons/activity';
export { default as ArrowLeft } from '@lucide/svelte/icons/arrow-left';
export { default as ArrowLeftRight } from '@lucide/svelte/icons/arrow-left-right';
export { default as Bell } from '@lucide/svelte/icons/bell';
export { default as BellOff } from '@lucide/svelte/icons/bell-off';
export { default as Boxes } from '@lucide/svelte/icons/boxes';
export { default as ChevronRight } from '@lucide/svelte/icons/chevron-right';
export { default as CloudDownload } from '@lucide/svelte/icons/cloud-download';
export { default as Columns2 } from '@lucide/svelte/icons/columns-2';
export { default as Cpu } from '@lucide/svelte/icons/cpu';
export { default as Database } from '@lucide/svelte/icons/database';
export { default as FileText } from '@lucide/svelte/icons/file-text';
export { default as Folder } from '@lucide/svelte/icons/folder';
export { default as FolderPlus } from '@lucide/svelte/icons/folder-plus';
export { default as HardDrive } from '@lucide/svelte/icons/hard-drive';
export { default as Pencil } from '@lucide/svelte/icons/pencil';
export { default as Plus } from '@lucide/svelte/icons/plus';
export { default as CircleQuestionMark } from '@lucide/svelte/icons/circle-question-mark';
export { default as Copy } from '@lucide/svelte/icons/copy';
export { default as Download } from '@lucide/svelte/icons/download';
export { default as EyeOff } from '@lucide/svelte/icons/eye-off';
export { default as Gauge } from '@lucide/svelte/icons/gauge';
export { default as GitBranch } from '@lucide/svelte/icons/git-branch';
export { default as History } from '@lucide/svelte/icons/history';
// Aliased: a bare `Image` export would shadow the DOM's own Image constructor
// for every importer of this module.
export { default as ImageIcon } from '@lucide/svelte/icons/image';
export { default as Inbox } from '@lucide/svelte/icons/inbox';
export { default as LoaderCircle } from '@lucide/svelte/icons/loader-circle';
export { default as PackageOpen } from '@lucide/svelte/icons/package-open';
export { default as Palette } from '@lucide/svelte/icons/palette';
export { default as PencilLine } from '@lucide/svelte/icons/pencil-line';
export { default as SlidersHorizontal } from '@lucide/svelte/icons/sliders-horizontal';
export { default as Plug } from '@lucide/svelte/icons/plug';
export { default as Receipt } from '@lucide/svelte/icons/receipt';
export { default as RotateCw } from '@lucide/svelte/icons/rotate-cw';
export { default as Route } from '@lucide/svelte/icons/route';
export { default as Scissors } from '@lucide/svelte/icons/scissors';
export { default as Server } from '@lucide/svelte/icons/server';
export { default as Settings } from '@lucide/svelte/icons/settings';
export { default as ShieldCheck } from '@lucide/svelte/icons/shield-check';
export { default as Sparkles } from '@lucide/svelte/icons/sparkles';
export { default as Square } from '@lucide/svelte/icons/square';
export { default as SquarePen } from '@lucide/svelte/icons/square-pen';
export { default as Terminal } from '@lucide/svelte/icons/terminal';
export { default as ChevronDown } from '@lucide/svelte/icons/chevron-down';
export { default as Trash2 } from '@lucide/svelte/icons/trash-2';
export { default as Maximize2 } from '@lucide/svelte/icons/maximize-2';
export { default as X } from '@lucide/svelte/icons/x';

export { toast } from 'svelte-sonner';
