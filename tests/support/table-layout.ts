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
  const restores = [
    stubProperty("clientHeight", (el) =>
      el.dataset.slot === "table-container" ? options.regionHeight() : 0
    ),
    stubProperty("offsetHeight", (el) =>
      el.tagName === "TR" && el.dataset.index != null ? rowHeight : 0
    ),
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
