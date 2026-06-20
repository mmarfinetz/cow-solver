#!/usr/bin/env python3
"""
LaTeX to Text-to-Speech Converter
Converts LaTeX documents with mathematical equations to natural language suitable for TTS.
"""

import re
import sys
from pathlib import Path

# Greek letters mapping
GREEK_LETTERS = {
    'alpha': 'alpha', 'beta': 'beta', 'gamma': 'gamma', 'delta': 'delta',
    'epsilon': 'epsilon', 'zeta': 'zeta', 'eta': 'eta', 'theta': 'theta',
    'iota': 'iota', 'kappa': 'kappa', 'lambda': 'lambda', 'mu': 'mu',
    'nu': 'nu', 'xi': 'xi', 'pi': 'pi', 'rho': 'rho',
    'sigma': 'sigma', 'tau': 'tau', 'upsilon': 'upsilon', 'phi': 'phi',
    'chi': 'chi', 'psi': 'psi', 'omega': 'omega',
    'Gamma': 'capital gamma', 'Delta': 'capital delta', 'Theta': 'capital theta',
    'Lambda': 'capital lambda', 'Xi': 'capital xi', 'Pi': 'capital pi',
    'Sigma': 'capital sigma', 'Phi': 'capital phi', 'Psi': 'capital psi',
    'Omega': 'capital omega'
}

# Math operators
MATH_OPERATORS = {
    '\\times': 'times',
    '\\cdot': 'dot',
    '\\div': 'divided by',
    '\\pm': 'plus or minus',
    '\\mp': 'minus or plus',
    '\\leq': 'less than or equal to',
    '\\geq': 'greater than or equal to',
    '\\le': 'less than or equal to',
    '\\ge': 'greater than or equal to',
    '\\neq': 'not equal to',
    '\\ne': 'not equal to',
    '\\approx': 'approximately equal to',
    '\\equiv': 'equivalent to',
    '\\propto': 'proportional to',
    '\\sim': 'similar to',
    '\\in': 'in',
    '\\notin': 'not in',
    '\\subset': 'subset of',
    '\\subseteq': 'subset or equal to',
    '\\supset': 'superset of',
    '\\supseteq': 'superset or equal to',
    '\\cup': 'union',
    '\\cap': 'intersection',
    '\\emptyset': 'empty set',
    '\\infty': 'infinity',
    '\\partial': 'partial derivative',
    '\\nabla': 'nabla',
    '\\sum': 'sum',
    '\\prod': 'product',
    '\\int': 'integral',
    '\\oint': 'contour integral',
    '\\to': 'to',
    '\\rightarrow': 'right arrow',
    '\\leftarrow': 'left arrow',
    '\\Rightarrow': 'implies',
    '\\Leftarrow': 'implied by',
    '\\Leftrightarrow': 'if and only if',
    '\\iff': 'if and only if',
    '\\forall': 'for all',
    '\\exists': 'there exists',
    '\\langle': 'left angle bracket',
    '\\rangle': 'right angle bracket',
    '\\lvert': 'absolute value of',
    '\\rvert': '',
    '\\lVert': 'norm of',
    '\\rVert': '',
    '\\left': '',
    '\\right': '',
    '\\Big': '',
    '\\big': '',
    '\\bigg': '',
    '\\Bigg': '',
    '\\argmax': 'arg max',
    '\\argmin': 'arg min',
    '\\max': 'maximum',
    '\\min': 'minimum',
    '\\sup': 'supremum',
    '\\inf': 'infimum',
    '\\lim': 'limit',
    '\\exp': 'exponential',
    '\\ln': 'natural log',
    '\\log': 'log',
    '\\sin': 'sine',
    '\\cos': 'cosine',
    '\\tan': 'tangent',
    '\\sqrt': 'square root of',
    '\\quad': ' ',
    '\\qquad': ' ',
    '\\,': ' ',
    '\\;': ' ',
    '\\:': ' ',
    '\\!': '',
}

# Custom macros from the paper
CUSTOM_MACROS = {
    '\\R': 'the real numbers',
    '\\N': 'the natural numbers',
    '\\E': 'expectation',
    '\\1': 'indicator function',
    '\\Var': 'variance',
    '\\Cov': 'covariance',
    '\\CVaR': 'C V a R',
    '\\VaR': 'V a R',
    '\\HV': 'hypervolume',
    '\\CFMM': 'constant function market maker',
    '\\MEV': 'M E V',
    '\\AMM': 'automated market maker',
    '\\DEX': 'decentralized exchange',
    '\\GA': 'genetic algorithm',
}

def remove_comments(text):
    """Remove LaTeX comments (lines starting with %)."""
    lines = text.split('\n')
    return '\n'.join(line for line in lines if not line.strip().startswith('%'))

def extract_document_content(text):
    """Extract content between \\begin{document} and \\end{document}."""
    match = re.search(r'\\begin\{document\}(.*?)\\end\{document\}', text, re.DOTALL)
    if match:
        return match.group(1)
    return text

def convert_section_headers(text):
    """Convert section headers to readable format."""
    # \section{Title} -> "Section: Title"
    text = re.sub(r'\\section\*?\{([^}]+)\}', r'\n\n=== SECTION: \1 ===\n', text)
    # \subsection{Title} -> "Subsection: Title"
    text = re.sub(r'\\subsection\*?\{([^}]+)\}', r'\n\nSubsection: \1\n', text)
    # \subsubsection{Title} -> "Subsubsection: Title"
    text = re.sub(r'\\subsubsection\*?\{([^}]+)\}', r'\n\nSubsubsection: \1\n', text)
    # \paragraph{Title}
    text = re.sub(r'\\paragraph\{([^}]+)\}', r'\n\nParagraph: \1\n', text)
    return text

def convert_environments(text):
    """Convert LaTeX environments to readable format."""
    # Abstract
    text = re.sub(r'\\begin\{abstract\}(.*?)\\end\{abstract\}', 
                  r'\n=== ABSTRACT ===\n\1\n=== END ABSTRACT ===\n', text, flags=re.DOTALL)
    
    # Remove figures (but keep captions)
    text = re.sub(r'\\begin\{figure\}.*?\\caption\{([^}]+)\}.*?\\end\{figure\}',
                  r'\n[Figure: \1]\n', text, flags=re.DOTALL)
    
    # Remove tables (but keep captions)
    text = re.sub(r'\\begin\{table\}.*?\\caption\{([^}]+)\}.*?\\end\{table\}',
                  r'\n[Table: \1]\n', text, flags=re.DOTALL)
    
    # Itemize/enumerate
    text = re.sub(r'\\begin\{itemize\}', '\nList:', text)
    text = re.sub(r'\\end\{itemize\}', '\n', text)
    text = re.sub(r'\\begin\{enumerate\}', '\nNumbered list:', text)
    text = re.sub(r'\\end\{enumerate\}', '\n', text)
    text = re.sub(r'\\item\s*', '\n  - ', text)
    
    # Theorems, definitions, etc.
    text = re.sub(r'\\begin\{(theorem|proposition|definition|problem)\}(.*?)\\end\{\1\}',
                  r'\n[\1] \2\n', text, flags=re.DOTALL | re.IGNORECASE)
    
    return text

def convert_inline_math(text):
    """Convert inline math $...$ to readable text."""
    def replace_math(match):
        math_content = match.group(1)
        return convert_math_expression(math_content)
    
    # Handle $...$ but be careful with \$
    text = re.sub(r'(?<!\\)\$([^\$]+)\$', replace_math, text)
    return text

def convert_display_math(text):
    """Convert display math \\[...\\] and $$...$$ to readable text."""
    def replace_math(match):
        math_content = match.group(1)
        return f"\n\nEquation: {convert_math_expression(math_content)}\n\n"
    
    # Handle \[...\]
    text = re.sub(r'\\\[(.*?)\\\]', replace_math, text, flags=re.DOTALL)
    # Handle $$...$$
    text = re.sub(r'\$\$(.*?)\$\$', replace_math, text, flags=re.DOTALL)
    
    return text

def convert_align_environments(text):
    """Convert align, equation, and similar environments."""
    def replace_align(match):
        content = match.group(1)
        # Split by &= or \\ to get individual equations
        equations = re.split(r'\\\\', content)
        result = "\n\nEquations:\n"
        for eq in equations:
            eq = eq.strip()
            if eq:
                # Remove alignment characters
                eq = eq.replace('&', ' ')
                result += f"  {convert_math_expression(eq)}\n"
        return result + "\n"
    
    # Handle align, align*, equation, equation*
    for env in ['align', 'equation', 'gather', 'multline']:
        text = re.sub(rf'\\begin\{{{env}\*?\}}(.*?)\\end\{{{env}\*?\}}',
                     replace_align, text, flags=re.DOTALL)
    
    return text

def convert_math_expression(expr):
    """Convert a mathematical expression to natural language."""
    expr = expr.strip()
    
    # Replace custom macros first
    for macro, replacement in CUSTOM_MACROS.items():
        expr = expr.replace(macro, replacement)
    
    # Handle fractions: \frac{a}{b} -> "a over b"
    expr = re.sub(r'\\frac\{([^}]+)\}\{([^}]+)\}', r'(\1) over (\2)', expr)
    
    # Handle subscripts: x_i -> "x sub i"
    expr = re.sub(r'([a-zA-Z])_\{([^}]+)\}', r'\1 sub \2', expr)
    expr = re.sub(r'([a-zA-Z])_([a-zA-Z0-9])', r'\1 sub \2', expr)
    
    # Handle superscripts: x^2 -> "x squared", x^n -> "x to the power of n"
    expr = re.sub(r'([a-zA-Z0-9]+)\^2\b', r'\1 squared', expr)
    expr = re.sub(r'([a-zA-Z0-9]+)\^3\b', r'\1 cubed', expr)
    expr = re.sub(r'([a-zA-Z0-9]+)\^\{([^}]+)\}', r'\1 to the power of \2', expr)
    expr = re.sub(r'([a-zA-Z0-9]+)\^([a-zA-Z0-9])', r'\1 to the power of \2', expr)
    
    # Handle sqrt: \sqrt{x} -> "square root of x"
    expr = re.sub(r'\\sqrt\{([^}]+)\}', r'square root of \1', expr)
    
    # Handle Greek letters
    for greek, spoken in GREEK_LETTERS.items():
        expr = expr.replace(f'\\{greek}', spoken)
    
    # Handle math operators
    for op, spoken in MATH_OPERATORS.items():
        expr = expr.replace(op, f' {spoken} ')
    
    # Handle text in math mode
    expr = re.sub(r'\\text\{([^}]+)\}', r'\1', expr)
    expr = re.sub(r'\\textnormal\{([^}]+)\}', r'\1', expr)
    expr = re.sub(r'\\textit\{([^}]+)\}', r'\1', expr)
    expr = re.sub(r'\\textbf\{([^}]+)\}', r'\1', expr)
    expr = re.sub(r'\\emph\{([^}]+)\}', r'\1', expr)
    
    # Handle parentheses and brackets
    expr = expr.replace('\\{', '{').replace('\\}', '}')
    expr = re.sub(r'\\left\(', '(', expr)
    expr = re.sub(r'\\right\)', ')', expr)
    expr = re.sub(r'\\left\[', '[', expr)
    expr = re.sub(r'\\right\]', ']', expr)
    
    # Handle mathbb (blackboard bold)
    expr = re.sub(r'\\mathbb\{([^}]+)\}', r'\1', expr)
    
    # Handle mathbf (bold)
    expr = re.sub(r'\\mathbf\{([^}]+)\}', r'\1', expr)
    expr = re.sub(r'\\bm\{([^}]+)\}', r'\1', expr)
    
    # Handle mathcal (calligraphic)
    expr = re.sub(r'\\mathcal\{([^}]+)\}', r'\1', expr)
    
    # Handle norm: ||x|| -> "norm of x"
    expr = re.sub(r'\\norm\{([^}]+)\}', r'norm of \1', expr)
    
    # Handle absolute value: |x| -> "absolute value of x"
    expr = re.sub(r'\\abs\{([^}]+)\}', r'absolute value of \1', expr)
    
    # Handle inner product
    expr = re.sub(r'\\ip\{([^}]+)\}\{([^}]+)\}', r'inner product of \1 and \2', expr)
    
    # Replace common patterns
    expr = expr.replace('\\dots', 'dot dot dot')
    expr = expr.replace('\\ldots', 'dot dot dot')
    expr = expr.replace('\\cdots', 'dot dot dot')
    expr = expr.replace('\\vdots', 'vertical dots')
    expr = expr.replace('\\ddots', 'diagonal dots')
    
    # Clean up spacing
    expr = re.sub(r'\s+', ' ', expr)
    expr = expr.strip()
    
    return expr

def remove_citations_and_refs(text):
    """Remove citation commands and references."""
    # Remove \cite{...}
    text = re.sub(r'\\cite\{[^}]+\}', '', text)
    # Remove \ref{...} and \label{...}
    text = re.sub(r'\\(ref|label|eqref|cref|Cref)\{[^}]+\}', 'the reference', text)
    return text

def remove_formatting_commands(text):
    """Remove LaTeX formatting commands."""
    # Remove \textbf, \textit, \emph, etc. but keep content
    text = re.sub(r'\\(textbf|textit|emph|texttt|textsc)\{([^}]+)\}', r'\2', text)
    
    # Remove \url but keep content
    text = re.sub(r'\\url\{([^}]+)\}', r'\1', text)
    
    # Remove \href{url}{text} -> keep text
    text = re.sub(r'\\href\{[^}]+\}\{([^}]+)\}', r'\1', text)
    
    # Remove title, author, date commands
    text = re.sub(r'\\(title|author|date)\{[^}]+\}', '', text)
    text = re.sub(r'\\maketitle', '', text)
    
    # Remove hypersetup
    text = re.sub(r'\\hypersetup\{[^}]+\}', '', text)
    
    return text

def clean_special_characters(text):
    """Clean up special LaTeX characters."""
    # Replace escaped characters
    text = text.replace('\\&', 'and')
    text = text.replace('\\%', 'percent')
    text = text.replace('\\#', 'number')
    text = text.replace('\\_', '_')
    text = text.replace('\\$', 'dollars')
    
    # Replace non-breaking space
    text = text.replace('~', ' ')
    
    # Replace quotes
    text = text.replace('``', '"')
    text = text.replace("''", '"')
    text = text.replace('`', "'")
    
    # Replace dashes
    text = text.replace('---', ' — ')
    text = text.replace('--', ' – ')
    
    return text

def clean_whitespace(text):
    """Clean up excessive whitespace."""
    # Replace multiple newlines with at most 2
    text = re.sub(r'\n{3,}', '\n\n', text)
    # Replace multiple spaces with single space
    text = re.sub(r' {2,}', ' ', text)
    # Remove trailing whitespace from lines
    text = '\n'.join(line.rstrip() for line in text.split('\n'))
    return text

def convert_latex_to_tts(latex_content):
    """Main conversion function."""
    text = latex_content
    
    # Step 1: Remove comments
    text = remove_comments(text)
    
    # Step 2: Extract document content
    text = extract_document_content(text)
    
    # Step 3: Convert environments (must be before math)
    text = convert_environments(text)
    
    # Step 4: Convert math
    text = convert_align_environments(text)
    text = convert_display_math(text)
    text = convert_inline_math(text)
    
    # Step 5: Convert sections
    text = convert_section_headers(text)
    
    # Step 6: Remove citations and references
    text = remove_citations_and_refs(text)
    
    # Step 7: Remove formatting
    text = remove_formatting_commands(text)
    
    # Step 8: Clean special characters
    text = clean_special_characters(text)
    
    # Step 9: Remove remaining LaTeX commands (simple ones)
    text = re.sub(r'\\[a-zA-Z]+\*?', '', text)
    
    # Step 10: Clean up brackets
    text = text.replace('{', '').replace('}', '')
    
    # Step 11: Clean whitespace
    text = clean_whitespace(text)
    
    return text

def main():
    """Main entry point."""
    if len(sys.argv) < 2:
        print("Usage: python3 latex-to-tts.py <input.tex> [output.txt]")
        sys.exit(1)
    
    input_file = Path(sys.argv[1])
    
    if not input_file.exists():
        print(f"Error: File '{input_file}' not found.")
        sys.exit(1)
    
    # Determine output file
    if len(sys.argv) >= 3:
        output_file = Path(sys.argv[2])
    else:
        output_file = input_file.with_suffix('.tts.txt')
    
    print(f"Converting {input_file} to text-to-speech format...")
    
    # Read input
    with open(input_file, 'r', encoding='utf-8') as f:
        latex_content = f.read()
    
    # Convert
    tts_text = convert_latex_to_tts(latex_content)
    
    # Write output
    with open(output_file, 'w', encoding='utf-8') as f:
        f.write(tts_text)
    
    print(f"✓ Conversion complete!")
    print(f"  Output written to: {output_file}")
    print(f"  Total characters: {len(tts_text):,}")
    print(f"\nYou can now use this file with any text-to-speech tool:")
    print(f"  - macOS: Select text and System Settings → Spoken Content")
    print(f"  - NaturalReader: Upload {output_file}")
    print(f"  - Speechify: Import {output_file}")
    print(f"  - CLI: say -f {output_file} (macOS)")

if __name__ == '__main__':
    main()

