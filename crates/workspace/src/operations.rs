use async_trait::async_trait;

use crate::{
    BinaryFile, FileEntry, FileVersion, RelativePath, TextFile, WorkspaceId, WorkspaceRecord,
    WorkspaceResult,
};

#[async_trait(?Send)]
pub trait WorkspaceRegistry: Send + Sync {
    async fn list(&self) -> WorkspaceResult<Vec<WorkspaceRecord>>;
    async fn get(&self, id: &WorkspaceId) -> WorkspaceResult<WorkspaceRecord>;
    async fn register(&self, absolute_path: &str) -> WorkspaceResult<WorkspaceRecord>;
    async fn touch(&self, id: &WorkspaceId) -> WorkspaceResult<()>;
    async fn remove(&self, id: &WorkspaceId) -> WorkspaceResult<()>;
}

#[async_trait(?Send)]
pub trait WorkspaceFiles: Send + Sync {
    async fn list(
        &self,
        workspace: &WorkspaceRecord,
        path: &RelativePath,
    ) -> WorkspaceResult<Vec<FileEntry>>;

    async fn stat(
        &self,
        workspace: &WorkspaceRecord,
        path: &RelativePath,
    ) -> WorkspaceResult<FileEntry>;

    async fn read_text(
        &self,
        workspace: &WorkspaceRecord,
        path: &RelativePath,
        max_bytes: u64,
    ) -> WorkspaceResult<TextFile>;

    async fn read_binary(
        &self,
        workspace: &WorkspaceRecord,
        path: &RelativePath,
        max_bytes: u64,
    ) -> WorkspaceResult<BinaryFile>;

    async fn create_file(
        &self,
        workspace: &WorkspaceRecord,
        path: &RelativePath,
    ) -> WorkspaceResult<FileEntry>;

    async fn create_directory(
        &self,
        workspace: &WorkspaceRecord,
        path: &RelativePath,
    ) -> WorkspaceResult<FileEntry>;

    async fn copy(
        &self,
        workspace: &WorkspaceRecord,
        source: &RelativePath,
        destination: &RelativePath,
    ) -> WorkspaceResult<()>;

    async fn move_entry(
        &self,
        workspace: &WorkspaceRecord,
        source: &RelativePath,
        destination: &RelativePath,
    ) -> WorkspaceResult<()>;

    async fn delete(&self, workspace: &WorkspaceRecord, path: &RelativePath)
    -> WorkspaceResult<()>;

    async fn write_text(
        &self,
        workspace: &WorkspaceRecord,
        path: &RelativePath,
        content: &str,
        expected: Option<&FileVersion>,
        max_bytes: u64,
    ) -> WorkspaceResult<FileVersion>;

    /// Save an editor buffer against its disk baseline. Adapters with coarse
    /// timestamps can also compare the original bytes before committing.
    async fn save_text(
        &self,
        workspace: &WorkspaceRecord,
        path: &RelativePath,
        content: &str,
        baseline: &TextFile,
        max_bytes: u64,
    ) -> WorkspaceResult<FileVersion> {
        self.write_text(workspace, path, content, Some(&baseline.version), max_bytes)
            .await
    }

    async fn write_binary(
        &self,
        workspace: &WorkspaceRecord,
        path: &RelativePath,
        content: &[u8],
        max_bytes: u64,
    ) -> WorkspaceResult<FileVersion>;
}
