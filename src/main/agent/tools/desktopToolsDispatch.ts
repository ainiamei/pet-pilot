import * as path from 'node:path';
import { captureAmbientContext } from '../../connectors/ambientContext';
import { getSharedUndoLedger } from '../../store/undoLedger';
import { executeImMessengerTool } from '../imMessengerTool';
import { executeNativeDesktopSkill, type NativeDesktopSkillArgs } from '../nativeDesktopSkills';
import type { ToolExecutionContext, ToolExecutionOutput } from './builtinTools';
import { executeCodeInterpreter, type CodeInterpreterArgs } from './codeInterpreter';
import { executeInteractiveCanvasTool, type InteractiveCanvasArgs } from './interactiveCanvas';
import { executeMediaTranscribeTool, type MediaTranscribeArgs } from './mediaTranscriber';
import { executeSystemQuickTool, type SystemQuickToolArgs } from './systemQuickTools';
import { executeUniversalFilePipeline, type UniversalFilePipelineArgs } from './universalFilePipeline';

export const DESKTOP_DISPATCHED_TOOL_NAMES = new Set([
  'im_messenger',
  'native_desktop_skill',
  'read_active_context',
  'system_quick_tools',
  'universal_file_pipeline',
  'code_interpreter',
  'render_interactive_canvas',
  'media_transcribe_and_summarize'
]);

/**
 * Modular dispatcher for desktop, IM, media, canvas, and universal file pipeline tools.
 * Extracted from `builtinTools.ts` to keep the main tool registry lean and testable.
 */
export async function tryExecuteDesktopUtilityTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolExecutionContext
): Promise<ToolExecutionOutput | null> {
  switch (name) {
    case 'im_messenger': {
      const { action, app } = args;
      if ((action !== 'send_text' && action !== 'send_file' && action !== 'open_chat' && action !== 'read_recent') ||
          (app !== 'wechat' && app !== 'wecom' && app !== 'lark' && app !== 'dingtalk')) {
        return { outcome: 'blocked', text: '请指定有效的即时通讯应用和操作。' };
      }
      const imRes = await executeImMessengerTool(
        {
          action, app,
          recipient: typeof args.recipient === 'string' ? args.recipient : undefined,
          text: typeof args.text === 'string' ? args.text : undefined,
          filePath: typeof args.filePath === 'string' ? args.filePath : undefined
        },
        {
          osDriver: ctx.osDriver,
          workspaceDir: ctx.currentCwd || ctx.workspaceDir,
          signal: ctx.signal,
          memories: ctx.store.getSettings().memories,
          userPromptHint: ctx.userPromptHint,
          journal: ctx.imJournal,
          selectedFiles: ctx.selectedFiles,
          approveSend: ctx.authorizeImSend
        }
      );
      return {
        outcome: imRes.ok ? 'ok' : 'blocked',
        imDispatchId: imRes.dispatchId,
        text: imRes.text,
        quickActions: imRes.quickActions
      };
    }

    case 'native_desktop_skill': {
      const skillRes = await executeNativeDesktopSkill(
        args as unknown as NativeDesktopSkillArgs,
        ctx.osDriver,
        ctx.signal
      );
      return {
        outcome: skillRes.ok ? 'ok' : 'blocked',
        text: skillRes.text
      };
    }

    case 'read_active_context': {
      const snap = await captureAmbientContext(ctx.osDriver, {
        alwaysCheckFinder: true,
        anyRunningBrowser: args.anyRunningBrowser !== false,
        includePageText: args.includePageText !== false,
        includeRecentDownloads: true,
        includeClipboard: true
      });
      const parts: string[] = ['🧭 本机实时上下文快照：'];
      if (snap.frontmostApp) {
        parts.push(`- 前台应用: ${snap.frontmostApp}${snap.windowTitle ? ` · ${snap.windowTitle}` : ''}`);
      }
      if (snap.selectedFiles.length > 0) {
        parts.push(`- Finder/资源管理器已选中文件 (${snap.selectedFiles.length} 项):\n  ${snap.selectedFiles.join('\n  ')}`);
      } else {
        parts.push('- Finder/资源管理器已选中文件: (当前无选中项)');
      }
      if (snap.recentDownloads?.length > 0) {
        parts.push(
          `- ~/Downloads 最近下载文件 (${snap.recentDownloads.length} 项):\n  ${snap.recentDownloads
            .map((d) => `${d.filePath} (${Math.max(1, Math.round(d.sizeBytes / 1024))}KB)`)
            .join('\n  ')}`
        );
      }
      if (snap.activeBrowser) {
        parts.push(
          `- 当前真实浏览器活动标签页 [${snap.activeBrowser.browser}]:\n  标题: ${snap.activeBrowser.title}\n  URL: ${snap.activeBrowser.url}${snap.activeBrowser.pageExcerpt ? `\n  正文摘录:\n${snap.activeBrowser.pageExcerpt}` : ''}`
        );
      }
      if (snap.selectedText) {
        parts.push(`- 当前高亮选中文本:\n${snap.selectedText}`);
      }
      if (snap.clipboardText) {
        parts.push(`- 剪贴板当前文本:\n${snap.clipboardText.slice(0, 800)}`);
      }
      return { text: parts.join('\n'), data: snap };
    }

    case 'system_quick_tools': {
      const sysRes = await executeSystemQuickTool(
        args as unknown as SystemQuickToolArgs,
        ctx.currentCwd || ctx.workspaceDir
      );
      return {
        outcome: sysRes.ok ? 'ok' : 'blocked',
        text: sysRes.text,
        data: sysRes.outputPath ? { outputPath: sysRes.outputPath } : undefined
      };
    }

    case 'universal_file_pipeline': {
      const ledger = getSharedUndoLedger(path.dirname(ctx.store.getWorkflowFile()));
      const pipeRes = await executeUniversalFilePipeline(args as unknown as UniversalFilePipelineArgs, {
        workspaceDir: ctx.currentCwd || ctx.workspaceDir,
        osDriver: ctx.osDriver,
        signal: ctx.signal,
        onBatchMoves: (label, moves) => {
          const transaction = ledger.recordBatchFileMoves(label, moves, { requireSeal: true });
          if (!transaction) return;
          ledger.sealTransaction(transaction.id);
          ctx.onUndoTransaction?.(transaction);
        }
      });
      return {
        outcome: pipeRes.ok ? 'ok' : 'blocked',
        text: pipeRes.text,
        data: pipeRes.outputPath ? { outputPath: pipeRes.outputPath } : undefined
      };
    }

    case 'code_interpreter': {
      const ciRes = await executeCodeInterpreter(args as unknown as CodeInterpreterArgs, {
        workspaceDir: ctx.currentCwd || ctx.workspaceDir,
        signal: ctx.signal
      });
      return {
        outcome: ciRes.ok ? 'ok' : 'blocked',
        text: ciRes.text,
        data: {
          exitCode: ciRes.exitCode,
          artifacts: ciRes.artifacts,
          outputPath: ciRes.artifacts[0]
        }
      };
    }

    case 'render_interactive_canvas': {
      const canvasRes = await executeInteractiveCanvasTool(
        args as unknown as InteractiveCanvasArgs,
        ctx.currentCwd || ctx.workspaceDir
      );
      return {
        outcome: canvasRes.ok ? 'ok' : 'blocked',
        text: canvasRes.text,
        data: canvasRes.filePath ? { filePath: canvasRes.filePath, outputPath: canvasRes.filePath } : undefined
      };
    }

    case 'media_transcribe_and_summarize': {
      const mediaRes = await executeMediaTranscribeTool(
        args as unknown as MediaTranscribeArgs,
        {
          baseDir: ctx.currentCwd || ctx.workspaceDir,
          aiConfig: ctx.aiConfig,
          osDriver: ctx.osDriver,
          addTodo: (todo) => ctx.store.addTodo(todo)
        }
      );
      return {
        outcome: mediaRes.ok ? 'ok' : 'blocked',
        text: mediaRes.text,
        data: mediaRes.outputPath
          ? { filePath: mediaRes.outputPath, outputPath: mediaRes.outputPath, syncedTodos: mediaRes.syncedTodos }
          : undefined
      };
    }

    default:
      return null;
  }
}
