import express from 'express';
const router = express.Router();
import { getDb } from '../config/services.config.js';

// Auth middleware is already applied at the server level before this router;
// every handler below reads and writes only rows of req.userId.

// A database that cannot be reached is a retryable 503, never an empty list or a 404.
function sendIfUnavailable(res, error) {
  if (!error || (error.code !== 'SERVICE_UNAVAILABLE' && error.status !== 503)) return false;
  res.set('Retry-After', '5');
  res.status(503).json({
    error: {
      message: 'The service is temporarily unavailable. Please try again.',
      code: 'SERVICE_UNAVAILABLE',
      retryable: true
    }
  });
  return true;
}

// True when the folder exists and belongs to the user.
async function ownsFolder(db, folderId, userId) {
  const { data, error } = await db
    .from('folders')
    .select('id')
    .eq('id', folderId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error && (error.code === 'SERVICE_UNAVAILABLE' || error.status === 503)) throw error;
  return !error && !!data;
}

// Create folder
router.post('/create', async (req, res) => {
  const { name, parent_folder_id } = req.body;
  
  try {
    const db = getDb();
    
    if (typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: { message: 'Folder name is required' } });
    }

    // A folder can only be placed inside one of the user's own folders.
    if (parent_folder_id && !(await ownsFolder(db, parent_folder_id, req.userId))) {
      return res.status(400).json({ error: { message: 'Parent folder not found', code: 'FOLDER_NOT_FOUND' } });
    }
    
    // Create folder
    const { data: folder, error } = await db
      .from('folders')
      .insert([{
        user_id: req.userId,
        name: name.trim(),
        parent_folder_id: parent_folder_id || null
      }])
      .select()
      .single();
    
    if (error) {
      if (sendIfUnavailable(res, error)) return;
      console.error('Error creating folder:', error);
      return res.status(500).json({ error: { message: 'Failed to create folder' } });
    }
    
    res.json({
      folder,
      message: 'Folder created successfully'
    });
  } catch (error) {
    if (sendIfUnavailable(res, error)) return;
    console.error('Create folder error:', error);
    res.status(500).json({ error: { message: 'Internal server error' } });
  }
});

// Get user folders
router.get('/list', async (req, res) => {
  
  try {
    const db = getDb();
    
    // Fetch folders from database
    const { data: folders, error } = await db
      .from('folders')
      .select('*')
      .eq('user_id', req.userId)
      .order('name', { ascending: true });
    
    if (error) {
      if (sendIfUnavailable(res, error)) return;
      console.error('Error fetching folders:', error);
      return res.status(500).json({ error: { message: 'Failed to fetch folders' } });
    }
    
    res.json({ folders: folders || [] });
  } catch (error) {
    if (sendIfUnavailable(res, error)) return;
    console.error('Folders list error:', error);
    res.status(500).json({ error: { message: 'Internal server error' } });
  }
});

// Update folder (PATCH, and PUT for clients that send the whole folder)
async function updateFolder(req, res) {
  const { folderId } = req.params;
  const { name, parent_folder_id } = req.body || {};
  
  try {
    const db = getDb();
    
    const updateData = {};
    if (name !== undefined) {
      if (typeof name !== 'string' || !name.trim()) {
        return res.status(400).json({ error: { message: 'Folder name is required' } });
      }
      updateData.name = name.trim();
    }
    if (parent_folder_id !== undefined) {
      if (parent_folder_id !== null) {
        if (parent_folder_id === folderId) {
          return res.status(400).json({ error: { message: 'A folder cannot be placed inside itself' } });
        }
        if (!(await ownsFolder(db, parent_folder_id, req.userId))) {
          return res.status(400).json({ error: { message: 'Parent folder not found', code: 'FOLDER_NOT_FOUND' } });
        }
      }
      updateData.parent_folder_id = parent_folder_id;
    }
    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ error: { message: 'Nothing to update' } });
    }
    
    const { data: folder, error } = await db
      .from('folders')
      .update(updateData)
      .eq('id', folderId)
      .eq('user_id', req.userId)
      .select()
      .maybeSingle();
    
    if (error) {
      if (sendIfUnavailable(res, error)) return;
      console.error('Error updating folder:', error);
      return res.status(500).json({ error: { message: 'Failed to update folder' } });
    }

    if (!folder) {
      return res.status(404).json({ error: { message: 'Folder not found' } });
    }
    
    res.json({ folder, message: 'Folder updated successfully' });
  } catch (error) {
    if (sendIfUnavailable(res, error)) return;
    console.error('Update folder error:', error);
    res.status(500).json({ error: { message: 'Internal server error' } });
  }
}

router.patch('/:folderId', updateFolder);
router.put('/:folderId', updateFolder);

// Delete folder
router.delete('/:folderId', async (req, res) => {
  const { folderId } = req.params;
  console.log('Deleting folder:', folderId);
  
  try {
    const db = getDb();
    
    // Check if folder has files
    const { count, error: countError } = await db
      .from('files')
      .select('*', { count: 'exact', head: true })
      .eq('folder_id', folderId)
      .eq('user_id', req.userId);

    // Without the count there is no telling whether files would be orphaned.
    if (countError) {
      if (sendIfUnavailable(res, countError)) return;
      console.error('Error checking folder contents:', countError);
      return res.status(500).json({ error: { message: 'Failed to delete folder' } });
    }
    
    if (count > 0) {
      return res.status(400).json({ 
        error: { message: 'Cannot delete folder that contains files' } 
      });
    }
    
    // Delete folder
    const { error } = await db
      .from('folders')
      .delete()
      .eq('id', folderId)
      .eq('user_id', req.userId);
    
    if (error) {
      if (sendIfUnavailable(res, error)) return;
      console.error('Error deleting folder:', error);
      return res.status(500).json({ error: { message: 'Failed to delete folder' } });
    }
    
    res.json({ message: 'Folder deleted successfully' });
  } catch (error) {
    if (sendIfUnavailable(res, error)) return;
    console.error('Delete folder error:', error);
    res.status(500).json({ error: { message: 'Internal server error' } });
  }
});

// Process folder (get all files in folder with chunks)
router.post('/:folderId/process', async (req, res) => {
  const { folderId } = req.params;
  console.log('Processing folder:', folderId);
  
  try {
    const db = getDb();
    
    // Get folder info
    const { data: folder, error: folderError } = await db
      .from('folders')
      .select('*')
      .eq('id', folderId)
      .eq('user_id', req.userId)
      .single();
    
    if (sendIfUnavailable(res, folderError)) return;
    if (folderError || !folder) {
      return res.status(404).json({ error: { message: 'Folder not found' } });
    }
    
    // Get all files in folder
    const { data: files, error: filesError } = await db
      .from('files')
      .select('*')
      .eq('folder_id', folderId)
      .eq('user_id', req.userId);
    
    if (filesError) {
      if (sendIfUnavailable(res, filesError)) return;
      console.error('Error fetching folder files:', filesError);
      return res.status(500).json({ error: { message: 'Failed to fetch folder files' } });
    }
    
    if (!files || files.length === 0) {
      return res.json({
        folderId: folder.id,
        folderName: folder.name,
        processedFiles: [],
        totalFiles: 0
      });
    }
    
    // Get all file IDs
    const fileIds = files.map(f => f.id);
    
    // Try to use optimized function to get all chunk counts in one query
    let chunkCounts = {};
    try {
      const { data: counts, error: countsError } = await db
        .rpc('get_file_chunk_counts', { p_file_ids: fileIds });
      
      if (!countsError && counts) {
        // Convert array to map for easy lookup
        counts.forEach(item => {
          chunkCounts[item.file_id] = parseInt(item.chunk_count) || 0;
        });
      } else {
        // Fallback to individual queries if function doesn't exist
        console.log('Using fallback chunk count implementation');
        for (const file of files) {
          try {
            const { count } = await db
              .from('file_chunks')
              .select('*', { count: 'exact', head: true })
              .eq('file_id', file.id);
            chunkCounts[file.id] = count || 0;
          } catch (error) {
            console.error(`Error checking file ${file.id}:`, error);
            chunkCounts[file.id] = -1; // Mark as error
          }
        }
      }
    } catch (error) {
      console.error('Error getting chunk counts:', error);
      // Fallback to individual queries
      for (const file of files) {
        try {
          const { count } = await db
            .from('file_chunks')
            .select('*', { count: 'exact', head: true })
            .eq('file_id', file.id);
          chunkCounts[file.id] = count || 0;
        } catch (error) {
          console.error(`Error checking file ${file.id}:`, error);
          chunkCounts[file.id] = -1; // Mark as error
        }
      }
    }
    
    // Process results
    const processedFiles = files.map(file => {
      const chunkCount = chunkCounts[file.id];
      
      if (chunkCount === -1) {
        return {
          id: file.id,
          name: file.name,
          type: file.type,
          size: file.size,
          status: 'error',
          error: 'Failed to check file status'
        };
      } else if (chunkCount > 0) {
        return {
          id: file.id,
          name: file.name,
          type: file.type,
          size: file.size,
          status: 'already_processed',
          chunkCount: chunkCount
        };
      } else {
        return {
          id: file.id,
          name: file.name,
          type: file.type,
          size: file.size,
          status: 'needs_processing',
          chunkCount: 0
        };
      }
    });
    
    res.json({
      folderId: folder.id,
      folderName: folder.name,
      processedFiles: processedFiles,
      totalFiles: files.length
    });
  } catch (error) {
    if (sendIfUnavailable(res, error)) return;
    console.error('Process folder error:', error);
    res.status(500).json({ error: { message: 'Internal server error' } });
  }
});

export default router;