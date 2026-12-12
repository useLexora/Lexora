export const BUDDY_V45_WSL_SPACES_SQL = `
ALTER TABLE spaces ADD COLUMN wsl_workspace TEXT CHECK (wsl_workspace IS NULL OR json_valid(wsl_workspace));
`
