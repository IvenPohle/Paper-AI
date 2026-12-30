// markers.js — values the text extraction returns instead of document text.

// A page or file without any readable text
const NO_TEXT = 'NO_TEXT';
// Prefix of the text returned when a PDF could not be processed at all
const EXTRACTION_FAILED = 'EXTRACTION_FAILED';

// Deadline categories as stored in the database (labels come from the locale files)
const DEADLINE_CATEGORIES = ['cancellation', 'payment', 'renewal', 'tax', 'other'];

module.exports = { NO_TEXT, EXTRACTION_FAILED, DEADLINE_CATEGORIES };
