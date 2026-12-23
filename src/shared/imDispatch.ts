/** A resolved target is immutable for the lifetime of one task, including recovery. */
export interface ImSendTarget {
  app: 'wechat' | 'wecom' | 'lark' | 'dingtalk';
  action: 'send_text' | 'send_file';
  recipient: string;
  text: string;
  filePath?: string;
}

export interface ImRequirement {
  app: ImSendTarget['app'];
  action?: ImSendTarget['action'];
  recipient?: string;
  file?: string;
  text?: string;
}

interface WindowProof {
  windowId: number;
  previousCount: number;
  heading?: string;
}

/** Bound before opening the app. No send has been attempted yet. */
export interface WeChatTarget {
  alias: string;
  recipient: string;
  text: string;
}

export interface WeChatDispatch extends WindowProof {
  recipient: string;
  text: string;
}

export interface WeChatFileDispatch extends WindowProof {
  recipient: string;
  filePath: string;
  caption?: string;
  captionDispatch?: WeChatDispatch;
}

export interface AdaptiveImDispatch extends WindowProof {
  captionPreviousCount?: number;
  bundleId?: string;
}

export interface SemanticImDispatch {
  appName: string;
  windowId: string;
  windowTitle: string;
  headingId?: string;
  editorId: string;
  recipient: string;
  text: string;
  filePath?: string;
  priorIds: string[];
}

export type ImProof =
  | { driver: 'wechat-text'; value: WeChatDispatch }
  | { driver: 'wechat-file'; value: WeChatFileDispatch }
  | { driver: 'mac'; value: AdaptiveImDispatch }
  | { driver: 'semantic'; value: SemanticImDispatch };

export interface ImDispatchRecord {
  id: string;
  direct: boolean;
  target: ImSendTarget;
  proof: ImProof;
  verified: boolean;
  fileVerified?: boolean;
}
