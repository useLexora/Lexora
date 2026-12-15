export const BUDDY_V50_SSH_SPACES_SQL = `
ALTER TABLE spaces ADD COLUMN ssh_workspace TEXT CHECK (
  ssh_workspace IS NULL OR (
    wsl_workspace IS NULL AND json_valid(ssh_workspace) AND json_type(ssh_workspace) = 'object'
  )
);

CREATE TRIGGER spaces_workspace_immutable
BEFORE UPDATE OF ssh_workspace, wsl_workspace ON spaces
WHEN NEW.ssh_workspace IS NOT OLD.ssh_workspace OR NEW.wsl_workspace IS NOT OLD.wsl_workspace
BEGIN
  SELECT RAISE(ABORT, 'SPACE_WORKSPACE_IMMUTABLE');
END;
`
