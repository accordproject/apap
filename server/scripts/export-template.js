#!/usr/bin/env node

/**
 * Script to convert an Accord Project template directory into a JSON file
 * in the org.accordproject.protocol@1.0.0.Template format for POST /templates/
 *
 * Usage:
 *   node export-template.js <template-directory> <output-json-file>
 */

const fs = require('fs');
const path = require('path');
const { Template } = require('@accordproject/cicero-core');

// The namespace cicero-core looks State types up in.
const RUNTIME_NAMESPACE = 'org.accordproject.runtime@0.2.0';
const RUNTIME_STATE_BASE_RE = /^org\.accordproject\.runtime@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\.State$/;

function selectMostSpecificStateType(template) {
  const stateTypes = template.getStateTypes();
  if (!Array.isArray(stateTypes) || stateTypes.length === 0) return undefined;

  const customStateTypes = stateTypes.filter((fqn) => !RUNTIME_STATE_BASE_RE.test(fqn));
  if (customStateTypes.length === 0) return undefined;
  if (customStateTypes.length === 1) return customStateTypes[0];

  const modelManager = template.getModelManager();
  if (!modelManager || typeof modelManager.getType !== 'function') return customStateTypes[0];

  const extended = new Set(
    customStateTypes.flatMap((fqn) =>
      modelManager.getType(fqn).getAllSuperTypeDeclarations().map((d) => d.getFullyQualifiedName()),
    ),
  );
  return customStateTypes.find((fqn) => !extended.has(fqn)) || customStateTypes[0];
}

/**
 * Converts template logo metadata into the Concerto `Blob` shape required by
 * `org.accordproject.protocol@1.0.0.Template`, matching `extractTemplateLogo`
 * in `server/handlers/templatebuilder.ts`.
 */
function extractTemplateLogo(metadata, packageJson) {
  const archiveLogo = typeof metadata.getLogo === 'function' ? metadata.getLogo() : null;
  if (Buffer.isBuffer(archiveLogo) && archiveLogo.length > 0) {
    return {
      $class: 'org.accordproject.protocol@1.0.0.Blob',
      base64: archiveLogo.toString('base64'),
      mimeType: 'image/png'
    };
  }

  const logo = packageJson.logo;
  if (typeof logo === 'string') {
    const match = /^data:([^;,]+)(?:;[^,]*)?;base64,([\s\S]+)$/i.exec(logo);
    return match
      ? {
          $class: 'org.accordproject.protocol@1.0.0.Blob',
          base64: match[2],
          mimeType: match[1]
        }
      : null;
  }
  if (logo && typeof logo === 'object' && !Array.isArray(logo)) {
    const { base64, mimeType } = logo;
    if (typeof base64 === 'string' && typeof mimeType === 'string') {
      return {
        $class: 'org.accordproject.protocol@1.0.0.Blob',
        base64,
        mimeType
      };
    }
  }
  return null;
}

async function main() {
  const [,, templateDir, outputFile] = process.argv;
  if (!templateDir || !outputFile) {
    console.error('Usage: node export-template.js <template-directory> <output-json-file>');
    process.exit(1);
  }

  if (!fs.existsSync(templateDir)) {
    console.error(`Error: Template directory "${templateDir}" does not exist`);
    process.exit(1);
  }

  try {
    // Load the template using Cicero API
    console.log(`Loading template from directory: ${templateDir}`);
    const template = await Template.fromDirectory(templateDir);
    
    // Get metadata from template
    const metadata = template.getMetadata();
    const packageJson = metadata.getPackageJson();
    
    // Get model manager and extract template type info
    const modelManager = template.getModelManager();
    await modelManager.updateExternalModels();
    
    const templateModelType = template.getTemplateModel();
    const fullyQualifiedTypeName = templateModelType.getFullyQualifiedName();
    
    // Get all CTO model files
    const modelFiles = modelManager.getModelFiles();
    const ctoFiles = modelFiles.map(mf => ({
      $class: 'org.accordproject.protocol@1.0.0.CtoFile',
      contents: mf.definitions,
      filename: mf.fileName && path.isAbsolute(mf.fileName)
        ? path.relative(templateDir, mf.fileName)
        : mf.fileName || `${mf.namespace}.cto`
    }));
    
    // Get template text (grammar)
    const templateText = template.getTemplate();
    
    // Get logic files
    let logic = null;
    const scriptManager = template.getScriptManager();
    const scripts = scriptManager.getScripts();
    
    if (scripts && scripts.length > 0) {
      const codeTypeForScript = (identifier) => {
        const lower = identifier.toLowerCase();
        if (lower.endsWith('.ts')) return 'TYPESCRIPT';
        if (lower.endsWith('.wasm')) return 'WASM_BYTES';
        if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'ES2015';
        return undefined;
      };

      const codes = scripts
      .filter(
        script => !script.identifier.startsWith('logic/generated/')
      ).flatMap(script => {
        const type = codeTypeForScript(script.identifier);
        if (!type) return [];
        return [{
          $class: 'org.accordproject.protocol@1.0.0.Code',
          id: script.identifier,
          type,
          encoding: type === 'WASM_BYTES' ? 'BASE64' : 'PLAIN_TEXT',
          value: script.getContents()
        }];
      });
      
      logic = {
        $class: 'org.accordproject.protocol@1.0.0.Logic',
        codes: codes
      };
      
      // Get most specific custom state type if defined. getStateTypes() throws
      // when the template does not import the runtime model, so check first.
      if (modelManager.getNamespaces().includes(RUNTIME_NAMESPACE)) {
        const stateType = selectMostSpecificStateType(template);
        if (stateType) {
          logic.stateType = stateType;
        }
      }
    }
    
    // Read sample request if available
    let sampleRequest = null;
    const requestPath = path.join(templateDir, 'request.json');
    if (fs.existsSync(requestPath)) {
      sampleRequest = fs.readFileSync(requestPath, 'utf8');
    }
    
    // Generate URI
    const templateName = packageJson.name || path.basename(templateDir);
    const uri = packageJson.uri || `resource:org.accordproject.protocol@1.0.0.Template#${templateName}`;
    
    // Get author - handle string or object format
    let author = '';
    if (typeof packageJson.author === 'string') {
      author = packageJson.author;
    } else if (packageJson.author && packageJson.author.name) {
      author = packageJson.author.name;
    }
    
    const accordproject = packageJson.accordproject || {};
    
    // Compose the Template JSON - all required fields per protocol.cto
    const templateJson = {
      $class: 'org.accordproject.protocol@1.0.0.Template',
      uri: uri,
      author: author || 'Unknown',
      displayName: packageJson.displayName || packageJson.name || templateName,
      version: packageJson.version || '1.0.0',
      description: packageJson.description,
      license: packageJson.license || 'Apache-2.0',
      keywords: packageJson.keywords || [],
      metadata: {
        $class: 'org.accordproject.protocol@1.0.0.TemplateMetadata',
        runtime: accordproject.runtime || 'typescript',
        template: accordproject.template || 'contract',
        cicero: accordproject.cicero || '^0.25.0'
      },
      logo: extractTemplateLogo(metadata, packageJson),
      templateModel: {
        $class: 'org.accordproject.protocol@1.0.0.TemplateModel',
        typeName: fullyQualifiedTypeName,
        model: {
          $class: 'org.accordproject.protocol@1.0.0.CtoModel',
          ctoFiles: ctoFiles
        }
      },
      text: {
        $class: 'org.accordproject.protocol@1.0.0.Text',
        templateText: templateText
      },
      logic: logic,
      sampleRequest: sampleRequest
    };

    fs.writeFileSync(outputFile, JSON.stringify(templateJson, null, 2), 'utf8');
    console.log(`✓ Template exported to ${outputFile}`);
    console.log(`  URI: ${uri}`);
    console.log(`  Type: ${fullyQualifiedTypeName}`);
    console.log(`  Model files: ${ctoFiles.length}`);
    console.log(`  Logic: ${logic ? 'Yes' : 'No'}`);
    console.log(`  Sample request: ${sampleRequest ? 'Yes' : 'No'}`);
  } catch (error) {
    console.error(`Error: ${error.message}`);
    if (error.stack) {
      console.error(error.stack);
    }
    process.exit(1);
  }
}

main();
