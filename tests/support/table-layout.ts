// happy-dom has no layout, so a `fillHeight` DataTable's list region measures
// 0 px tall and its row virtualizer renders no rows. This gives the region
// (`data-slot="table-container"`) a height and every virtualised row (a `<tr>`
// carrying `data-index`) a height, which is all the virtualizer reads
// (`clientHeight` for the scroller, `offsetHeight` for rows). Call it in
// `beforeEach` and the returned function in `afterEach`.

export const TEST_ROW_HEIGHT = 48;

export function stubTableLayout(options: {
  /** The list region's height; read on every access, so a test can change it. */
  regionHeight: () => number;
  rowHeight?: number;
}): () => void {
  const rowHeight = options.rowHeight ?? TEST_ROW_HEIGHT;
  return stubLayout(
    (el) =>
      el.dataset.slot === "table-container" ? options.regionHeight() : 0,
    (el) => (el.tagName === "TR" && el.dataset.index != null ? rowHeight : 0)
  );
}

/** The same for the issue board: each column's height and its cards' height. */
export function stubBoardLayout(options: {
  columnHeight: () => number;
  cardHeight?: number;
}): () => void {
  const cardHeight = options.cardHeight ?? 96;
  return stubLayout(
    (el) => (el.dataset.boardColumn == null ? 0 : options.columnHeight()),
    (el) => (el.tagName === "DIV" && el.dataset.index != null ? cardHeight : 0)
  );
}

function stubLayout(
  clientHeight: (el: HTMLElement) => number,
  offsetHeight: (el: HTMLElement) => number
): () => void {
  const restores = [
    stubProperty("clientHeight", clientHeight),
    stubProperty("offsetHeight", offsetHeight),
  ];
  return () => {
    for (const restore of restores) restore();
  };
}

function stubProperty(
  prop: "clientHeight" | "offsetHeight",
  get: (el: HTMLElement) => number
): () => void {
  const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop);
  Object.defineProperty(HTMLElement.prototype, prop, {
    configurable: true,
    get(this: HTMLElement) {
      return get(this);
    },
  });
  return () => {
    if (original) Object.defineProperty(HTMLElement.prototype, prop, original);
  };
}
