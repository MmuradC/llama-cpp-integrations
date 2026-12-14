/**
 * Keeps the model dropdown's "Favorite models" hearts in step with the provider pages' "Pin to chat" buttons.
 * The dropdown reads `LlamaUi.favoriteModels` (FAVORITE_MODELS_LOCALSTORAGE_KEY in storage.constants.ts; the key is copied here because panel/frontend imports no $lib barrels). A pin writes the registered id "<provider>/<sanitized real id>" (same scheme as load_remote_model_presets() and server.py's _registered_id()).
 * The provider pages' own favorite shortlists ("opencode-favorite-models" etc.) stay browser-local and are untouched.
 */
const MAIN_FAVORITES_KEY = "LlamaUi.favoriteModels";

export function syncMainFavorites(registeredId: string, active: boolean): void {
  try {
    const raw = localStorage.getItem(MAIN_FAVORITES_KEY);
    const next = new Set(JSON.parse(raw ?? "[]") as string[]);

    if (active) next.add(registeredId);
    else next.delete(registeredId);

    localStorage.setItem(MAIN_FAVORITES_KEY, JSON.stringify([...next]));
  } catch {
    // The favorites list is cosmetic; a failed write must never fail the pin.
  }
}
