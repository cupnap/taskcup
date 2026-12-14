// Native installs run the API and archive worker under two users in a private group.
export const archiveFileMode = () => process.env.TASKCUP_SHARED_ARCHIVE_FILES === '1' ? 0o660 : 0o600;
export const archiveDirectoryMode = () => process.env.TASKCUP_SHARED_ARCHIVE_FILES === '1' ? 0o2770 : 0o700;
