/** Custom dropdown (button + popover listbox): replaces native <select>
 *  and the wizard's long radio lists. Pure HTML-side, full keyboard support.
 *  Usage: dropMenuHTML(id, btnLabel, listHTML, filterPh?) then bindDropMenu(id, {onPick}).
 *  Options = `[data-dropval="…"]` elements; filter = `[data-dropfilter]` (optional). */
export function dropMenuHTML(id: string, btnLabel: string, listHTML: string, filterPh?: string): string {
  return (
    '<div class="dropmenu" id="' +
    id +
    '">' +
    '<button type="button" class="inp dropmenu-btn" data-dropbtn aria-haspopup="listbox" aria-expanded="false">' +
    '<span data-droplabel>' +
    btnLabel +
    "</span>" +
    '<svg class="ic dropchev" aria-hidden="true"><use href="#i-chevron-right"/></svg>' +
    "</button>" +
    '<div class="dropmenu-pop" hidden><div role="listbox" data-droplist>' +
    (filterPh
      ? '<input class="inp" data-dropfilter placeholder="' + filterPh + '" autocomplete="off" style="margin-bottom:6px">'
      : "") +
    listHTML +
    "</div></div></div>"
  );
}

/** Wires a dropdown: pick on click/Enter, arrows, Escape, outside click, live filter. */
export function bindDropMenu(id: string, onPick: (value: string) => void): void {
  const root = document.getElementById(id);
  if (!root) return;
  const btn = root.querySelector("[data-dropbtn]") as HTMLButtonElement | null;
  const pop = root.querySelector(".dropmenu-pop") as HTMLElement | null;
  const list = root.querySelector("[data-droplist]") as HTMLElement | null;
  const filter = root.querySelector("[data-dropfilter]") as HTMLInputElement | null;
  if (!btn || !pop || !list) return;

  const items = (): HTMLElement[] =>
    Array.from(list.querySelectorAll("[data-dropval]")).filter((o) => (o as HTMLElement).style.display !== "none") as HTMLElement[];

  const setOpen = (open: boolean) => {
    document.querySelectorAll(".dropmenu-pop").forEach((p) => {
      if (p !== pop) (p as HTMLElement).hidden = true;
    });
    document.querySelectorAll("[data-dropbtn]").forEach((b) => {
      if (b !== btn) b.setAttribute("aria-expanded", "false");
    });
    pop.hidden = !open;
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    btn.classList.toggle("open", open);
    if (open) {
      if (filter) {
        filter.value = "";
        filterItems("");
        filter.focus();
      } else {
        focusIdx(hl());
      }
    }
  };
  const isOpen = () => !pop.hidden;
  const hl = (): number => {
    const els = items();
    const i = els.findIndex((o) => o.classList.contains("hl"));
    return i === -1 ? 0 : i;
  };
  const focusIdx = (i: number) => {
    const els = items();
    if (!els.length) return;
    const n = ((i % els.length) + els.length) % els.length;
    els.forEach((o) => o.classList.remove("hl"));
    els[n].classList.add("hl");
    els[n].scrollIntoView({ block: "nearest" });
  };
  const filterItems = (q: string) => {
    const query = q.trim().toLowerCase();
    list.querySelectorAll("[data-dropval]").forEach((o) => {
      const txt = (o.textContent || "").toLowerCase();
      (o as HTMLElement).style.display = !query || txt.includes(query) ? "" : "none";
    });
    focusIdx(0);
  };
  const pick = (value: string) => {
    setOpen(false);
    btn.focus();
    onPick(value);
  };

  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    setOpen(!isOpen());
  });
  const focusFirst = () => {
    const els = items();
    focusIdx(0);
    els[0]?.focus();
  };
  const pickHl = () => {
    const els = items();
    if (els[hl()]) pick(els[hl()].getAttribute("data-dropval") || "");
  };
  btn.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (!isOpen()) {
        setOpen(true);
        // With a filter, setOpen() already focused it: keep it there so the
        // user can type right away (focusFirst() used to steal the focus).
        if (!filter) focusFirst();
      } else if (e.key === "Enter" || e.key === " ") {
        pickHl();
      } else {
        focusIdx(hl() + 1);
        items()[hl()]?.focus();
      }
    } else if (e.key === "ArrowUp" && isOpen()) {
      e.preventDefault();
      focusIdx(hl() - 1);
      items()[hl()]?.focus();
    } else if (e.key === "Escape" && isOpen()) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    }
  });
  list.addEventListener("click", (e) => {
    const o = (e.target as HTMLElement).closest("[data-dropval]") as HTMLElement | null;
    if (o) pick(o.getAttribute("data-dropval") || "");
  });
  list.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusIdx(hl() + 1);
      items()[hl()]?.focus();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      focusIdx(hl() - 1);
      items()[hl()]?.focus();
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      pickHl();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      btn.focus();
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  });
  // Options must be keyboard-focusable (roving via .hl + tabindex).
  list.querySelectorAll("[data-dropval]").forEach((o) => o.setAttribute("tabindex", "-1"));
  filter?.addEventListener("input", () => filterItems(filter.value));
  filter?.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      focusIdx(0);
      (items()[0] as HTMLElement | undefined)?.focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      btn.focus();
    }
  });
  // One document listener per bound menu: it removes itself once the menu
  // left the DOM (each wizard step / re-render used to stack a new one that
  // kept the detached menu alive forever).
  const onDocDown = (e: PointerEvent) => {
    if (!root.isConnected) {
      document.removeEventListener("pointerdown", onDocDown);
      return;
    }
    if (isOpen() && !root.contains(e.target as Node)) setOpen(false);
  };
  document.addEventListener("pointerdown", onDocDown);
}

/** Button label = HTML of the selected option (without the check). */
export function dropLabel(rootId: string, value: string): void {
  const root = document.getElementById(rootId);
  const label = root?.querySelector("[data-droplabel]") as HTMLElement | null;
  const opt = root?.querySelector('[data-dropval="' + value.replace(/"/g, "") + '"]') as HTMLElement | null;
  if (!label || !opt) return;
  const clone = opt.cloneNode(true) as HTMLElement;
  clone.querySelector(".owner-check")?.remove();
  clone.removeAttribute("data-dropval");
  label.innerHTML = "";
  label.appendChild(clone);
  label.firstElementChild?.removeAttribute("role");
}
