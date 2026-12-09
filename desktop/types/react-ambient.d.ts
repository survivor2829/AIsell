/// <reference types="vite/client" />

declare namespace React {
  type Key = string | number | bigint;
  type ReactText = string | number;
  type ReactChild = ReactElement | ReactText;
  type ReactNode = ReactElement | string | number | boolean | Iterable<ReactNode> | null | undefined;

  interface ReactElement<P = any, T extends string | JSXElementConstructor<any> = string | JSXElementConstructor<any>> {
    type: T;
    props: P;
    key: string | null;
  }
  type JSXElementConstructor<P> = ((props: P) => ReactNode) | (new (props: P) => any);

  type RefCallback<T> = { bivarianceHack(instance: T | null): void }["bivarianceHack"];
  type Ref<T> = RefCallback<T> | RefObject<T> | null;
  interface RefObject<T> {
    readonly current: T | null;
  }
  interface MutableRefObject<T> {
    current: T;
  }

  type SetStateAction<S> = S | ((prevState: S) => S);
  type Dispatch<A> = (value: A) => void;
  type EffectCallback = () => void | (() => void);
  type DependencyList = readonly unknown[];
  type PropsWithChildren<P = unknown> = P & { children?: ReactNode };
  type FC<P = {}> = (props: P) => ReactNode;
  type FunctionComponent<P = {}> = FC<P>;
  type ComponentType<P = {}> = FC<P> | (new (props: P) => any);
  type ReactEventHandler<T = Element> = (event: SyntheticEvent<T>) => void;

  interface ErrorInfo {
    componentStack?: string | null;
  }

  class Component<P = {}, S = {}> {
    constructor(props: P);
    readonly props: Readonly<P>;
    state: Readonly<S>;
    componentDidCatch?(error: Error, errorInfo: ErrorInfo): void;
    render(): ReactNode;
  }

  interface Context<T> {
    Provider: ComponentType<{ value: T; children?: ReactNode }>;
    Consumer: ComponentType<{ children: (value: T) => ReactNode }>;
  }

  interface CSSProperties {
    [key: string]: string | number | undefined;
  }

  interface SyntheticEvent<T = Element, E = Event> {
    bubbles: boolean;
    cancelable: boolean;
    currentTarget: EventTarget & T;
    defaultPrevented: boolean;
    eventPhase: number;
    isTrusted: boolean;
    nativeEvent: E;
    preventDefault(): void;
    stopPropagation(): void;
    target: EventTarget & T;
    timeStamp: number;
    type: string;
  }

  interface ChangeEvent<T = Element> extends SyntheticEvent<T> {
    target: EventTarget & T;
  }
  interface FormEvent<T = Element> extends SyntheticEvent<T> {}
  interface MouseEvent<T = Element, E = globalThis.MouseEvent> extends SyntheticEvent<T, E> {
    detail: number;
    button: number;
    buttons: number;
    clientX: number;
    clientY: number;
    altKey: boolean;
    ctrlKey: boolean;
    metaKey: boolean;
    shiftKey: boolean;
  }
  interface KeyboardEvent<T = Element> extends SyntheticEvent<T, globalThis.KeyboardEvent> {
    altKey: boolean;
    charCode: number;
    code: string;
    ctrlKey: boolean;
    key: string;
    keyCode: number;
    metaKey: boolean;
    repeat: boolean;
    shiftKey: boolean;
  }
  interface FocusEvent<T = Element> extends SyntheticEvent<T, globalThis.FocusEvent> {
    relatedTarget: (EventTarget & Element) | null;
  }
  interface DragEvent<T = Element> extends MouseEvent<T, globalThis.DragEvent> {
    dataTransfer: DataTransfer;
  }
  interface PointerEvent<T = Element> extends MouseEvent<T, globalThis.PointerEvent> {
    pointerId: number;
    pointerType: string;
  }
  interface ClipboardEvent<T = Element> extends SyntheticEvent<T, globalThis.ClipboardEvent> {
    clipboardData: DataTransfer;
  }
  interface WheelEvent<T = Element> extends MouseEvent<T, globalThis.WheelEvent> {
    deltaX: number;
    deltaY: number;
  }

  interface DOMAttributes<T> {
    children?: ReactNode;
    dangerouslySetInnerHTML?: { __html: string };
    onClick?: (event: MouseEvent<T>) => void;
    onDoubleClick?: (event: MouseEvent<T>) => void;
    onMouseDown?: (event: MouseEvent<T>) => void;
    onMouseUp?: (event: MouseEvent<T>) => void;
    onMouseMove?: (event: MouseEvent<T>) => void;
    onMouseEnter?: (event: MouseEvent<T>) => void;
    onMouseLeave?: (event: MouseEvent<T>) => void;
    onPointerDown?: (event: PointerEvent<T>) => void;
    onPointerMove?: (event: PointerEvent<T>) => void;
    onPointerUp?: (event: PointerEvent<T>) => void;
    onPointerCancel?: (event: PointerEvent<T>) => void;
    onChange?: (event: ChangeEvent<T>) => void;
    onInput?: (event: FormEvent<T>) => void;
    onSubmit?: (event: FormEvent<T>) => void;
    onReset?: (event: FormEvent<T>) => void;
    onKeyDown?: (event: KeyboardEvent<T>) => void;
    onKeyUp?: (event: KeyboardEvent<T>) => void;
    onKeyPress?: (event: KeyboardEvent<T>) => void;
    onFocus?: (event: FocusEvent<T>) => void;
    onBlur?: (event: FocusEvent<T>) => void;
    onDragStart?: (event: DragEvent<T>) => void;
    onDragEnter?: (event: DragEvent<T>) => void;
    onDragOver?: (event: DragEvent<T>) => void;
    onDragLeave?: (event: DragEvent<T>) => void;
    onDrop?: (event: DragEvent<T>) => void;
    onPointerEnter?: (event: PointerEvent<T>) => void;
    onPointerLeave?: (event: PointerEvent<T>) => void;
    onContextMenu?: (event: MouseEvent<T>) => void;
    onPlay?: (event: SyntheticEvent<T>) => void;
    onPause?: (event: SyntheticEvent<T>) => void;
    onPaste?: (event: ClipboardEvent<T>) => void;
    onScroll?: (event: SyntheticEvent<T>) => void;
    onWheel?: (event: WheelEvent<T>) => void;
    onLoad?: (event: SyntheticEvent<T>) => void;
    onError?: (event: SyntheticEvent<T>) => void;
    onEnded?: (event: SyntheticEvent<T>) => void;
    onTimeUpdate?: (event: SyntheticEvent<T>) => void;
    onLoadedMetadata?: (event: SyntheticEvent<T>) => void;
    onToggle?: (event: SyntheticEvent<T>) => void;
  }

  interface HTMLAttributes<T = HTMLElement> extends DOMAttributes<T> {
    id?: string;
    className?: string;
    style?: CSSProperties;
    title?: string;
    hidden?: boolean;
    autoFocus?: boolean;
    spellCheck?: boolean;
    tabIndex?: number;
    role?: string;
    lang?: string;
    dir?: string;
    inputMode?: "none" | "text" | "tel" | "url" | "email" | "numeric" | "decimal" | "search";
    draggable?: boolean | "true" | "false";
    contentEditable?: boolean | "true" | "false" | "inherit";
    suppressContentEditableWarning?: boolean;
    htmlFor?: string;
    ref?: Ref<T>;
    key?: Key;
    [dataAttr: `data-${string}`]: unknown;
    [ariaAttr: `aria-${string}`]: unknown;
  }

  interface SVGAttributes<T = SVGElement> extends HTMLAttributes<T> {
    xmlns?: string;
    viewBox?: string;
    width?: number | string;
    height?: number | string;
    fill?: string;
    fillOpacity?: number | string;
    stroke?: string;
    strokeOpacity?: number | string;
    strokeWidth?: number | string;
    strokeLinecap?: "butt" | "round" | "square" | "inherit";
    strokeLinejoin?: "miter" | "round" | "bevel" | "inherit";
    strokeDasharray?: string | number;
    strokeDashoffset?: string | number;
    pathLength?: number | string;
    textAnchor?: "start" | "middle" | "end" | "inherit";
    fontSize?: number | string;
    fontWeight?: number | string;
    fontFamily?: string;
    d?: string;
    cx?: number | string;
    cy?: number | string;
    r?: number | string;
    rx?: number | string;
    ry?: number | string;
    x?: number | string;
    y?: number | string;
    x1?: number | string;
    y1?: number | string;
    x2?: number | string;
    y2?: number | string;
    points?: string;
    transform?: string;
    opacity?: number | string;
    preserveAspectRatio?: string;
  }

  type VideoHTMLAttributes<T = HTMLVideoElement> = HTMLAttributes<T> & {
    src?: string;
    poster?: string;
    controls?: boolean;
    controlsList?: string;
    autoPlay?: boolean;
    muted?: boolean;
    loop?: boolean;
    playsInline?: boolean;
    preload?: string;
    width?: number | string;
    height?: number | string;
  };
  type DetailedHTMLProps<E extends HTMLAttributes<T>, T> = E;
}

declare namespace JSX {
  type Element = React.ReactElement<any, any>;
  interface IntrinsicAttributes {
    key?: React.Key | null;
  }
  interface ElementChildrenAttribute {
    children: {};
  }
  type WebElem<T extends HTMLElement = HTMLElement, Extra = {}> = React.HTMLAttributes<T> & Extra;
  interface IntrinsicElements {
    a: WebElem<HTMLAnchorElement, { href?: string; target?: string; rel?: string; download?: unknown }>;
    article: WebElem;
    aside: WebElem;
    audio: WebElem<HTMLAudioElement, { src?: string; controls?: boolean; autoPlay?: boolean; preload?: string; loop?: boolean }>;
    b: WebElem;
    blockquote: WebElem;
    br: WebElem;
    button: WebElem<HTMLButtonElement, { type?: "button" | "submit" | "reset"; disabled?: boolean; name?: string; value?: string }>;
    canvas: WebElem<HTMLCanvasElement, { width?: number | string; height?: number | string }>;
    circle: React.SVGAttributes<SVGCircleElement>;
    code: WebElem;
    col: WebElem<HTMLElement, { span?: number }>;
    colgroup: WebElem;
    datalist: WebElem<HTMLDataListElement>;
    defs: React.SVGAttributes<SVGDefsElement>;
    details: WebElem<HTMLDetailsElement, { open?: boolean }>;
    dialog: WebElem<HTMLDialogElement, { open?: boolean; onCancel?: (event: React.SyntheticEvent<HTMLDialogElement>) => void; onClose?: (event: React.SyntheticEvent<HTMLDialogElement>) => void }>;
    div: WebElem<HTMLDivElement>;
    dl: WebElem;
    dt: WebElem;
    dd: WebElem;
    em: WebElem;
    fieldset: WebElem<HTMLFieldSetElement, { disabled?: boolean; name?: string }>;
    figcaption: WebElem;
    figure: WebElem;
    footer: WebElem;
    form: WebElem<HTMLFormElement, { action?: string; method?: string; noValidate?: boolean }>;
    g: React.SVGAttributes<SVGGElement>;
    h1: WebElem<HTMLHeadingElement>;
    h2: WebElem<HTMLHeadingElement>;
    h3: WebElem<HTMLHeadingElement>;
    h4: WebElem<HTMLHeadingElement>;
    h5: WebElem<HTMLHeadingElement>;
    h6: WebElem<HTMLHeadingElement>;
    header: WebElem;
    hr: WebElem;
    i: WebElem;
    iframe: WebElem<HTMLIFrameElement, { src?: string; srcDoc?: string; allow?: string; sandbox?: string; loading?: "eager" | "lazy"; referrerPolicy?: string }>;
    img: WebElem<HTMLImageElement, { src?: string; alt?: string; width?: number | string; height?: number | string; loading?: "eager" | "lazy"; decoding?: "async" | "auto" | "sync" }>;
    input: WebElem<HTMLInputElement, { type?: string; value?: string | number | readonly string[]; defaultValue?: string | number; checked?: boolean; defaultChecked?: boolean; disabled?: boolean; readOnly?: boolean; required?: boolean; placeholder?: string; name?: string; list?: string; min?: number | string; max?: number | string; step?: number | string; minLength?: number; maxLength?: number; accept?: string; multiple?: boolean; autoFocus?: boolean; autoComplete?: string; pattern?: string }>;
    kbd: WebElem;
    label: WebElem<HTMLLabelElement>;
    legend: WebElem<HTMLLegendElement>;
    li: WebElem<HTMLLIElement, { value?: number }>;
    line: React.SVGAttributes<SVGLineElement>;
    linearGradient: React.SVGAttributes<SVGLinearGradientElement>;
    main: WebElem;
    mark: WebElem;
    nav: WebElem;
    ol: WebElem<HTMLOListElement, { start?: number }>;
    output: WebElem<HTMLOutputElement, { htmlFor?: string; name?: string }>;
    optgroup: WebElem<HTMLOptGroupElement, { disabled?: boolean; label?: string }>;
    option: WebElem<HTMLOptionElement, { disabled?: boolean; label?: string; value?: string | number }>;
    p: WebElem<HTMLParagraphElement>;
    path: React.SVGAttributes<SVGPathElement>;
    polygon: React.SVGAttributes<SVGPolygonElement>;
    polyline: React.SVGAttributes<SVGPolylineElement>;
    pre: WebElem<HTMLPreElement>;
    progress: WebElem<HTMLProgressElement, { max?: number | string; value?: string | readonly string[] | number }>;
    rect: React.SVGAttributes<SVGRectElement>;
    section: WebElem;
    select: WebElem<HTMLSelectElement, { value?: string | number | readonly string[]; defaultValue?: string | number; disabled?: boolean; multiple?: boolean; name?: string; required?: boolean }>;
    small: WebElem;
    source: WebElem<HTMLSourceElement, { src?: string; type?: string }>;
    span: WebElem<HTMLSpanElement>;
    stop: React.SVGAttributes<SVGStopElement> & { offset?: string; stopColor?: string; stopOpacity?: number | string };
    strong: WebElem;
    sub: WebElem;
    summary: WebElem;
    sup: WebElem;
    svg: React.SVGAttributes<SVGSVGElement>;
    table: WebElem<HTMLTableElement>;
    tbody: WebElem<HTMLTableSectionElement>;
    td: WebElem<HTMLTableCellElement, { colSpan?: number; rowSpan?: number }>;
    text: React.SVGAttributes<SVGTextElement>;
    textarea: WebElem<HTMLTextAreaElement, { value?: string | number | readonly string[]; defaultValue?: string; disabled?: boolean; readOnly?: boolean; required?: boolean; placeholder?: string; name?: string; rows?: number; cols?: number; minLength?: number; maxLength?: number }>;
    tfoot: WebElem<HTMLTableSectionElement>;
    th: WebElem<HTMLTableCellElement, { colSpan?: number; rowSpan?: number; scope?: string }>;
    thead: WebElem<HTMLTableSectionElement>;
    time: WebElem<HTMLTimeElement, { dateTime?: string }>;
    title: WebElem<HTMLTitleElement> | React.SVGAttributes<SVGTitleElement>;
    tr: WebElem<HTMLTableRowElement>;
    tspan: React.SVGAttributes<SVGTSpanElement>;
    ul: WebElem<HTMLUListElement>;
    video: React.VideoHTMLAttributes<HTMLVideoElement>;
  }
}

declare module "react" {
  export import Component = React.Component;
  export import ErrorInfo = React.ErrorInfo;
  export import ReactNode = React.ReactNode;
  export import ReactElement = React.ReactElement;
  export import FC = React.FC;
  export import FunctionComponent = React.FunctionComponent;
  export import ComponentType = React.ComponentType;
  export import CSSProperties = React.CSSProperties;
  export import Key = React.Key;
  export import Ref = React.Ref;
  export import RefObject = React.RefObject;
  export import MutableRefObject = React.MutableRefObject;
  export import PropsWithChildren = React.PropsWithChildren;
  export import SyntheticEvent = React.SyntheticEvent;
  export import ChangeEvent = React.ChangeEvent;
  export import FormEvent = React.FormEvent;
  export import MouseEvent = React.MouseEvent;
  export import KeyboardEvent = React.KeyboardEvent;
  export import FocusEvent = React.FocusEvent;
  export import DragEvent = React.DragEvent;
  export import PointerEvent = React.PointerEvent;
  export import ClipboardEvent = React.ClipboardEvent;
  export import WheelEvent = React.WheelEvent;
  export import Context = React.Context;
  export import HTMLAttributes = React.HTMLAttributes;
  export import VideoHTMLAttributes = React.VideoHTMLAttributes;
  export import DetailedHTMLProps = React.DetailedHTMLProps;
  export import Dispatch = React.Dispatch;
  export import SetStateAction = React.SetStateAction;
  export import ReactEventHandler = React.ReactEventHandler;

  export const Fragment: ComponentType<{ key?: Key; children?: ReactNode }>;
  export const StrictMode: ComponentType<{ children?: ReactNode }>;
  export const Suspense: ComponentType<{ fallback?: ReactNode; children?: ReactNode }>;
  export function createElement(type: any, props?: any, ...children: ReactNode[]): ReactElement;
  export function lazy<T extends ComponentType<any>>(load: () => Promise<{ default: T }>): T;
  export function useState<S>(initialState: S | (() => S)): [S, Dispatch<SetStateAction<S>>];
  export function useState<S = undefined>(): [S | undefined, Dispatch<SetStateAction<S | undefined>>];
  export function useEffect(effect: EffectCallback, deps?: DependencyList): void;
  export function useLayoutEffect(effect: EffectCallback, deps?: DependencyList): void;
  export function useId(): string;
  export function useImperativeHandle<T, R extends T>(ref: Ref<T> | undefined, init: () => R, deps?: DependencyList): void;
  export function useRef<T>(initialValue: T): MutableRefObject<T>;
  export function useRef<T>(initialValue: T | null): RefObject<T>;
  export function useRef<T = undefined>(): MutableRefObject<T | undefined>;
  export function useMemo<T>(factory: () => T, deps: DependencyList): T;
  export function useCallback<T extends (...args: any[]) => any>(callback: T, deps: DependencyList): T;
  export function useReducer<S, A>(reducer: (state: S, action: A) => S, initialState: S): [S, Dispatch<A>];
  export function useContext<T>(context: Context<T>): T;
  export function createContext<T>(defaultValue: T): Context<T>;
  export function memo<P extends object>(component: FC<P>): FC<P>;
  export function forwardRef<T, P = {}>(render: (props: P, ref: Ref<T>) => ReactNode): (props: P & { ref?: Ref<T> }) => ReactElement | null;
  export function startTransition(callback: () => void): void;

  const ReactDefault: {
    Component: typeof React.Component;
    Fragment: typeof Fragment;
    StrictMode: typeof StrictMode;
    Suspense: typeof Suspense;
    createElement: typeof createElement;
    lazy: typeof lazy;
    useState: typeof useState;
    useEffect: typeof useEffect;
    useLayoutEffect: typeof useLayoutEffect;
    useId: typeof useId;
    useImperativeHandle: typeof useImperativeHandle;
    useRef: typeof useRef;
    useMemo: typeof useMemo;
    useCallback: typeof useCallback;
    useReducer: typeof useReducer;
    useContext: typeof useContext;
    createContext: typeof createContext;
    memo: typeof memo;
    forwardRef: typeof forwardRef;
    startTransition: typeof startTransition;
  };
  export default ReactDefault;
}

declare module "react/jsx-runtime" {
  export function jsx(type: unknown, props: unknown, key?: React.Key): React.ReactElement;
  export function jsxs(type: unknown, props: unknown, key?: React.Key): React.ReactElement;
  export const Fragment: React.ComponentType<{ key?: React.Key; children?: React.ReactNode }>;
}

declare module "react/jsx-dev-runtime" {
  export function jsxDEV(type: unknown, props: unknown, key?: React.Key, isStatic?: boolean, source?: unknown, self?: unknown): React.ReactElement;
  export const Fragment: React.ComponentType<{ key?: React.Key; children?: React.ReactNode }>;
}

declare module "react-dom" {
  export function createPortal(children: React.ReactNode, container: Element | DocumentFragment, key?: React.Key | null): React.ReactElement;
  export function flushSync<R>(fn: () => R): R;
}

declare module "react-dom/client" {
  export interface Root {
    render(children: React.ReactNode): void;
    unmount(): void;
  }
  export function createRoot(container: Element | DocumentFragment): Root;
}
