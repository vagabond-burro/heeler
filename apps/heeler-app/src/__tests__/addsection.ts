// Adds a section to the photograph through the Adjustments panel's Add
// list, the way a person does: the panel lists what the graph holds, so
// a test that works in a section the photograph does not start with
// adds it first.
import { fireEvent, screen } from "@testing-library/react";

const slugOf = (title: string) => title.toLowerCase().replace(/[^a-z0-9]+/g, "-");

/** Opens Add (if it is not open) and picks `title` from its list. */
export function addSection(title: string): void {
  if (!screen.queryByTestId("section-add-list")) fireEvent.click(screen.getByTestId("section-add"));
  fireEvent.click(screen.getByTestId(`section-add-${slugOf(title)}`));
}

/** Adds a Color Set: the block's own add button once the photograph
 * has a set, Add's list for the first. */
export function addFirstOrNextColorSet(): void {
  const button = screen.queryByTestId("add-color-set");
  if (button) fireEvent.click(button);
  else addSection("Color Sets");
}
